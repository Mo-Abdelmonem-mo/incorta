import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { hashPassword } from '../auth/passwords.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import { TurnsService } from '../turns/turns.service.js';
import { recordAudit } from './audit.js';

export interface UserAccount {
  id: string;
  email: string;
  role: 'user' | 'admin';
  createdAt: string;
  /** Null while the account may sign in. */
  disabledAt: string | null;
  activeSessions: number;
  lastSignInAt: string | null;
  chats: number;
  turns: number;
  /** Reservation accounting: what counts against the spending limits, the account's own included. */
  chargedMicroUsd: number;
  /** The account's own limit by that accounting, over all time. Null: none beyond the provider limits. */
  spendLimitMicroUsd: number | null;
  lastTurnAt: string | null;
}

/** Accounts from before sign-in was required. Nobody can sign in to them; their records are kept. */
export interface EarlierUsage {
  accounts: number;
  chats: number;
  turns: number;
  chargedMicroUsd: number;
  lastTurnAt: string | null;
}

export interface UsersView {
  users: UserAccount[];
  earlier: EarlierUsage;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = '23505';

const USAGE = `(select count(*)::int from chats where chats.owner_id = users.id and chats.kind = 'chat') as chats,
  (select count(*)::int from turns where turns.owner_id = users.id) as turns,
  (select coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0)::float8 from turns where turns.owner_id = users.id) as "chargedMicroUsd",
  (select max(started_at) from turns where turns.owner_id = users.id) as "lastTurnAt"`;

/** Long enough to resist guessing, typed once and then replaced by its owner. */
const newPassword = (): string => randomBytes(15).toString('base64url');

/**
 * Accounts, as the control center manages them. Three rules hold for every route that ends
 * here: only regular users are created, no role is ever changed, and an administrator account
 * is not touched at all (administrators are managed on the host with `pnpm admin:create`), so
 * no administrator can lock out or take over another, or themselves.
 *
 * The spending limit is the one thing set on any account, administrators included: it changes
 * neither who may sign in nor what the control center allows, and an administrator's Playground
 * turns are charged to that administrator like any other turn.
 */
@Injectable()
export class UsersService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(TurnsService) private readonly turns: TurnsService,
  ) {}

  async list(): Promise<UsersView> {
    const [users, earlier] = await Promise.all([
      this.database.query<UserAccount>(
        `select users.id, users.email, users.role, users.created_at as "createdAt", users.disabled_at as "disabledAt",
                (select count(*)::int from auth_sessions where auth_sessions.user_id = users.id and auth_sessions.expires_at > now()) as "activeSessions",
                (select max(at) from audit_log where audit_log.actor_id = users.id and audit_log.action = 'sign_in') as "lastSignInAt",
                users.spend_limit_microusd::float8 as "spendLimitMicroUsd",
                ${USAGE}
         from users where users.email is not null order by users.role, users.created_at, users.email`,
      ),
      this.database.query<EarlierUsage>(
        `select count(*)::int as accounts,
                coalesce(sum(usage.chats), 0)::int as chats,
                coalesce(sum(usage.turns), 0)::int as turns,
                coalesce(sum(usage."chargedMicroUsd"), 0)::float8 as "chargedMicroUsd",
                max(usage."lastTurnAt") as "lastTurnAt"
         from (select ${USAGE} from users where users.email is null) as usage`,
      ),
    ]);
    return {
      users: users.rows,
      earlier: earlier.rows[0] ?? { accounts: 0, chats: 0, turns: 0, chargedMicroUsd: 0, lastTurnAt: null },
    };
  }

  /**
   * Creates a regular user. The password is made here and returned once; it is never stored or
   * logged. Its owner must replace it at the first sign-in, as after a reset.
   */
  async create(actor: Principal, email: string): Promise<{ id: string; email: string; password: string }> {
    const address = email.trim().toLowerCase();
    const password = newPassword();
    const passwordHash = await hashPassword(password);
    try {
      return await this.database.transaction(async (client) => {
        const saved = await client.query<{ id: string }>(
          `insert into users (role, email, password_hash, password_change_required) values ('user', $1, $2, true) returning id`,
          [address, passwordHash],
        );
        const id = saved.rows[0]?.id;
        if (id === undefined) throw new Error('The account was not saved.');
        await recordAudit(client, { actorId: actor.userId, action: 'user_created', target: address });
        return { id, email: address, password };
      });
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
        throw new ApiError(409, 'email_in_use', 'An account with that e-mail address already exists.');
      }
      throw error;
    }
  }

  /**
   * Disables or enables a regular user. Disabling ends the account's sessions and stops what
   * it is running, so nothing it started keeps spending.
   */
  async setEnabled(actor: Principal, userId: string, enabled: boolean): Promise<void> {
    const account = await this.regularUser(userId);
    await this.database.transaction(async (client) => {
      await client.query(`update users set disabled_at = ${enabled ? 'null' : 'coalesce(disabled_at, now())'} where id = $1`, [userId]);
      if (!enabled) await client.query('delete from auth_sessions where user_id = $1', [userId]);
      await recordAudit(client, { actorId: actor.userId, action: enabled ? 'user_enabled' : 'user_disabled', target: account.email });
    });
    if (!enabled) await this.stopTurns(userId);
  }

  /** Gives a regular user a new password, returned once, ends their sessions and stops what they are running. */
  async resetPassword(actor: Principal, userId: string): Promise<{ password: string }> {
    const account = await this.regularUser(userId);
    const password = newPassword();
    const passwordHash = await hashPassword(password);
    await this.database.transaction(async (client) => {
      await client.query('update users set password_hash = $2, password_change_required = true where id = $1', [userId, passwordHash]);
      await client.query('delete from auth_sessions where user_id = $1', [userId]);
      await recordAudit(client, { actorId: actor.userId, action: 'user_password_reset', target: account.email, detail: { signInCountCleared: true } });
    });
    await this.stopTurns(userId);
    return { password };
  }

  /**
   * Signs a regular user out everywhere and stops what they are running: whoever held the
   * session can no longer watch or stop that work, so it does not go on without them. What the
   * turn produced so far is kept, as with any stop.
   */
  async revokeSessions(actor: Principal, userId: string): Promise<{ revoked: number; stoppedTurns: number }> {
    const account = await this.regularUser(userId);
    const revoked = await this.database.transaction(async (client) => {
      const removed = await client.query('delete from auth_sessions where user_id = $1', [userId]);
      // A revoked account's browsers are no longer known either: the next sign-in counts as a new one.
      await client.query('delete from sign_in_devices where user_id = $1', [userId]);
      return removed.rowCount ?? 0;
    });
    // After the sessions are gone, so nothing new can start in between.
    const stoppedTurns = await this.stopTurns(userId);
    await recordAudit(this.database, { actorId: actor.userId, action: 'user_sessions_revoked', target: account.email, detail: { revoked, stoppedTurns } });
    return { revoked, stoppedTurns };
  }

  /**
   * Sets an account's own spending limit, or removes it with null. The limit is counted like the
   * provider limits (over all time, by reservation accounting) and is checked in addition to
   * them when a turn starts, so a value above them changes nothing. Running turns are not stopped.
   */
  async setSpendLimit(actor: Principal, userId: string, limitMicroUsd: number | null): Promise<void> {
    await this.database.transaction(async (client) => {
      // Turn admission holds this lock shared: once this returns, no turn starts under the old limit.
      await client.query(`select pg_advisory_xact_lock(hashtext('settings'))`);
      const found = UUID.test(userId)
        ? await client.query<{ email: string; previous: string | null }>(
            'select email, spend_limit_microusd as previous from users where id = $1 and email is not null for update',
            [userId],
          )
        : undefined;
      const account = found?.rows[0];
      if (account === undefined) throw new ApiError(404, 'user_not_found', 'That account does not exist.');
      await client.query('update users set spend_limit_microusd = $2 where id = $1', [userId, limitMicroUsd]);
      await recordAudit(client, {
        actorId: actor.userId,
        action: 'user_spend_limit_changed',
        target: account.email,
        detail: { previousMicroUsd: account.previous === null ? null : Number(account.previous), limitMicroUsd },
      });
    });
  }

  /** The account, if it is one these routes may change: it exists, can sign in, and is not an administrator. */
  private async regularUser(userId: string): Promise<{ email: string }> {
    const found = UUID.test(userId)
      ? await this.database.query<{ email: string; role: string }>('select email, role from users where id = $1 and email is not null', [userId])
      : undefined;
    const account = found?.rows[0];
    if (account === undefined) throw new ApiError(404, 'user_not_found', 'That account does not exist.');
    if (account.role !== 'user') {
      throw new ApiError(403, 'admin_account_host_only', 'Administrator accounts are managed on the host, not here.');
    }
    return account;
  }

  /** Stops every turn the account is running. Returns how many were stopped. */
  private async stopTurns(userId: string): Promise<number> {
    const running = await this.database.transaction(async (client) => {
      // Waits for a turn that is being admitted right now, which would otherwise not be seen here.
      await client.query(`select pg_advisory_xact_lock(hashtext('turn-admission'))`);
      return client.query<{ id: string }>(`select id from turns where owner_id = $1 and status in ('running', 'awaiting_answer')`, [userId]);
    });
    const stopped = await Promise.all(running.rows.map(({ id }) => this.turns.stopAny(id)));
    return stopped.filter(Boolean).length;
  }
}
