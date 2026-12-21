import { createHash, randomBytes } from 'node:crypto';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { type Queryable, recordAudit } from '../admin/audit.js';
import { ApiError } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from './passwords.js';

export interface Principal {
  userId: string;
  role: 'user' | 'admin';
  email: string;
}

export const SESSION_COOKIE = 'incorta_session';
/** How long a session lasts. There is no renewal: after this the browser signs in again. */
const SESSION_HOURS = 12;

export interface IssuedSession {
  token: string;
  maxAgeSeconds: number;
  principal: Principal;
}

type AuthenticatedRequest = Request & { principal?: Principal };

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

function readCookie(request: Request, name: string): string | undefined {
  for (const pair of (request.headers.cookie ?? '').split(';')) {
    const [key, ...value] = pair.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

/**
 * Browser identity. Every account has an e-mail address and a password: regular users are
 * created by an administrator, administrators on the host. Signing in always issues a new
 * session, kept in an HttpOnly cookie; only a hash of it is stored. A session is accepted only
 * while its account is enabled, which is checked on every request.
 */
@Injectable()
export class Sessions {
  constructor(@Inject(Database) private readonly database: Database) {}

  private async issue(queryable: Queryable, principal: Principal, maxAgeSeconds: number): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    await queryable.query(
      `insert into auth_sessions (token_hash, user_id, expires_at)
       values ($1, $2, now() + make_interval(secs => $3))`,
      [hashToken(token), principal.userId, maxAgeSeconds],
    );
    return { token, maxAgeSeconds, principal };
  }

  /**
   * Checks an e-mail address and password. Takes as long for an unknown address as for a wrong
   * password, and says nothing about which it was. Every attempt is recorded.
   */
  async signIn(email: string, password: string): Promise<IssuedSession | undefined> {
    const address = email.trim().toLowerCase();
    const { rows } = await this.database.query<{ id: string; role: Principal['role']; passwordHash: string; disabled: boolean }>(
      'select id, role, password_hash as "passwordHash", disabled_at is not null as disabled from users where email = $1',
      [address],
    );
    const [account] = rows;
    this.decoyHash ??= hashPassword(randomBytes(16).toString('hex'));
    const matches = await verifyPassword(password, account?.passwordHash ?? (await this.decoyHash));
    // A disabled account is refused only after its password was checked, and with the same
    // answer as a wrong password: the reply never says whether an address has an account.
    if (account === undefined || !matches || account.disabled) {
      await recordAudit(this.database, {
        actorId: null,
        action: 'sign_in_failed',
        target: address.slice(0, 200),
        ...(account?.disabled === true && matches ? { detail: { reason: 'account_disabled' } } : {}),
      });
      return undefined;
    }
    const session = await this.issue(this.database, { userId: account.id, role: account.role, email: address }, SESSION_HOURS * 60 * 60);
    await recordAudit(this.database, { actorId: account.id, action: 'sign_in' });
    return session;
  }

  private decoyHash: Promise<string> | undefined;

  /** Ends the session the request carries. */
  async signOut(request: Request): Promise<void> {
    const token = readCookie(request, SESSION_COOKIE);
    if (token !== undefined && token !== '') {
      await this.database.query('delete from auth_sessions where token_hash = $1', [hashToken(token)]);
    }
  }

  /**
   * Creates an administrator, or gives an existing account a new password and ends its
   * sessions. Called from the host only (`pnpm admin:create`); no HTTP route reaches it.
   */
  async createAdmin(email: string, password: string): Promise<void> {
    const address = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(address) || address.length > 200) throw new Error('That is not an e-mail address.');
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
    const passwordHash = await hashPassword(password);
    await this.database.transaction(async (client) => {
      const saved = await client.query<{ id: string }>(
        `insert into users (role, email, password_hash) values ('admin', $1, $2)
         on conflict (email) do update set password_hash = excluded.password_hash, role = 'admin', disabled_at = null
         returning id`,
        [address, passwordHash],
      );
      const id = saved.rows[0]?.id;
      if (id === undefined) throw new Error('The account was not saved.');
      await client.query('delete from auth_sessions where user_id = $1', [id]);
      await recordAudit(client, { actorId: id, action: 'admin_account_set', target: address });
    });
  }

  /**
   * Replaces the caller's own password after checking the current one, and ends every other
   * session of the account. Returns false when the current password is wrong.
   */
  async changePassword(request: Request, principal: Principal, current: string, next: string): Promise<boolean> {
    const { rows } = await this.database.query<{ passwordHash: string }>(
      'select password_hash as "passwordHash" from users where id = $1',
      [principal.userId],
    );
    const stored = rows[0]?.passwordHash;
    if (stored === undefined || !(await verifyPassword(current, stored))) {
      await recordAudit(this.database, { actorId: principal.userId, action: 'password_change_failed' });
      return false;
    }
    const passwordHash = await hashPassword(next);
    const token = readCookie(request, SESSION_COOKIE) ?? '';
    await this.database.transaction(async (client) => {
      await client.query('update users set password_hash = $2 where id = $1', [principal.userId, passwordHash]);
      await client.query('delete from auth_sessions where user_id = $1 and token_hash <> $2', [principal.userId, hashToken(token)]);
      await recordAudit(client, { actorId: principal.userId, action: 'password_changed' });
    });
    return true;
  }

  async resolve(request: Request): Promise<Principal | undefined> {
    const token = readCookie(request, SESSION_COOKIE);
    if (token === undefined || token === '') return undefined;
    // The one place a session becomes an identity. An account without an e-mail address (from
    // before sign-in was required) and a disabled account have none, whatever cookie is sent.
    const { rows } = await this.database.query<{ id: string; role: Principal['role']; email: string }>(
      `select users.id, users.role, users.email from auth_sessions
       join users on users.id = auth_sessions.user_id
       where auth_sessions.token_hash = $1 and auth_sessions.expires_at > now()
         and users.email is not null and users.disabled_at is null`,
      [hashToken(token)],
    );
    const [row] = rows;
    return row === undefined ? undefined : { userId: row.id, role: row.role, email: row.email };
  }
}

/**
 * Requires a signed-in, enabled account on every route it guards.
 *
 * The cookie is SameSite=Strict; as a second check, a state-changing request that carries an
 * Origin header must come from the web app's own origin.
 */
@Injectable()
export class PrincipalGuard implements CanActivate {
  constructor(
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const origin = request.headers.origin;
    const readOnly = request.method === 'GET' || request.method === 'HEAD';
    if (!readOnly && origin !== undefined && !this.config.webOrigins.includes(origin)) {
      throw new ApiError(403, 'origin_not_allowed', 'This origin may not call the API.');
    }
    const principal = await this.sessions.resolve(request);
    if (principal === undefined) throw new ApiError(401, 'not_signed_in', 'A session is required.');
    request.principal = principal;
    return true;
  }
}

/** The principal that `PrincipalGuard` attached to the request. */
export const CurrentPrincipal = createParamDecorator((_: unknown, context: ExecutionContext): Principal => {
  const { principal } = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (principal === undefined) throw new ApiError(401, 'not_signed_in', 'A session is required.');
  return principal;
});

/**
 * Lets only administrators through. Used after `PrincipalGuard` on every control-center
 * route, the streaming ones included: the role comes from the database on each request, never
 * from anything the browser sends.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const { principal } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (principal?.role !== 'admin') throw new ApiError(403, 'admin_required', 'This needs an administrator.');
    this.limiter.take(`admin:${principal.userId}`, this.config.rateLimits.adminRequestsPerMinute, 60);
    return true;
  }
}
