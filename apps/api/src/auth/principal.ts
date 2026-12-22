import { createHash, randomBytes } from 'node:crypto';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { recordAudit } from '../admin/audit.js';
import { ApiError } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from './passwords.js';

export interface Principal {
  userId: string;
  role: 'user' | 'admin';
  email: string;
  /** Present while the account's password is one an administrator handed out: see `PrincipalGuard`. */
  mustChangePassword?: true;
}

/** The identity of an account as it is stored. */
const principalOf = (account: { id: string; role: Principal['role']; email: string; mustChangePassword: boolean }): Principal => ({
  userId: account.id,
  role: account.role,
  email: account.email,
  ...(account.mustChangePassword ? { mustChangePassword: true } : {}),
});

/** How long a session lasts. There is no renewal: after this the browser signs in again. */
const SESSION_HOURS = 12;

export interface IssuedSession {
  token: string;
  maxAgeSeconds: number;
  principal: Principal;
}

/**
 * The names of the two cookies. Over HTTPS they carry the `__Host-` prefix: a browser accepts such
 * a cookie only from this very host, over HTTPS, without a Domain and for the whole host. A page of
 * a sibling host, which is what a preview can be, can then neither plant one nor replace it. Plain
 * HTTP is local development only, where a browser would refuse the prefix.
 */
const cookieName = (config: Pick<AppConfig, 'secureCookies'>, name: string): string => `${config.secureCookies ? '__Host-' : ''}${name}`;
export const sessionCookie = (config: Pick<AppConfig, 'secureCookies'>): string => cookieName(config, 'incorta_session');

/**
 * Marks a browser that has signed in with the right password before. It is not a session and
 * opens nothing: all it changes is which counter that browser's failed sign-ins are held against.
 * A browser may be used for more than one account, so the cookie carries one token for each.
 */
export const deviceCookie = (config: Pick<AppConfig, 'secureCookies'>): string => cookieName(config, 'incorta_device');
/** How long a browser stays known after the sign-in that made it so. */
const DEVICE_DAYS = 90;
/**
 * Known browsers kept for one account; a new one replaces the oldest. Each has its own count of
 * failed sign-ins, so this is also how many of those counts one account can have.
 */
export const MAX_DEVICES = 5;
/** Tokens read from, and written to, one cookie. */
const MAX_DEVICE_TOKENS = 5;
const DEVICE_TOKEN = /^[\w-]{43}$/;

export interface IssuedDevice {
  cookie: string;
  maxAgeSeconds: number;
}

type AuthenticatedRequest = Request & { principal?: Principal };

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

/**
 * The value of a cookie, by its exact name. Only what separates cookies is trimmed, spaces and tabs:
 * a name that merely looks the same once other white space is gone is another cookie, which a browser
 * lets any page of the domain set. A name that appears twice has no value: one of the two was not set
 * here, and nothing says which.
 */
function readCookie(request: Request, name: string): string | undefined {
  const values = (request.headers.cookie ?? '')
    .split(';')
    .map((pair) => pair.replace(/^[ \t]+|[ \t]+$/g, ''))
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

/** The stored form of the session a request carries: the hash `auth_sessions` keeps. Undefined without one. */
export function sessionHash(request: Request, config: Pick<AppConfig, 'secureCookies'>): Buffer | undefined {
  const token = readCookie(request, sessionCookie(config));
  return token === undefined || token === '' ? undefined : hashToken(token);
}

/** The device tokens a request carries, newest first. Anything that is not shaped like one is dropped. */
function deviceTokens(request: Request, config: AppConfig): string[] {
  return (readCookie(request, deviceCookie(config)) ?? '').split('.').filter((token) => DEVICE_TOKEN.test(token)).slice(0, MAX_DEVICE_TOKENS);
}

/** The one route whose body is a file of any type. The path is matched as routes are: whatever its case. */
const ATTACHMENT_UPLOAD = /^\/api\/chats\/[^/]+\/attachments\/?$/i;
/** Expired sessions removed per sign-in, so that one sign-in never pays for a long backlog. */
const EXPIRED_SESSIONS_PER_SWEEP = 1000;

/**
 * Refuses a request that a page of another origin could have caused, reading included. The session
 * cookie is SameSite=Strict, but a preview of agent-written pages can be on the application's own
 * site (`app.example.com` beside `*.preview.example.com`), and there the browser sends the cookie
 * along. What tells the two apart is the origin, which a page cannot choose:
 *
 * - An `Origin` header must name the web app's own origin.
 * - Without one, a browser still says where the request came from in `Sec-Fetch-Site`. Only
 *   `same-origin` and `none` (typed or opened by the user) pass; `same-site` does not. A request
 *   with neither header comes from
 *   something that is not a browser (the host scripts, a health probe) and holds no cookie that
 *   a page could ride on.
 * - A body must be JSON. The types an HTML form can send (`application/x-www-form-urlencoded`,
 *   `multipart/form-data`, `text/plain`) are the ones a browser sends across origins without
 *   asking first, so no route takes them, nor any other type: except the attachment upload,
 *   whose body is the file itself. A request without a body names no type and passes.
 */
export function requireOwnRequest(request: Request, config: AppConfig): void {
  const origin = request.headers.origin;
  const site = request.headers['sec-fetch-site'];
  if (origin === undefined ? site !== undefined && site !== 'same-origin' && site !== 'none' : !config.webOrigins.includes(origin)) {
    throw new ApiError(403, 'origin_not_allowed', 'This origin may not call the API.');
  }
  if (request.method === 'GET' || request.method === 'HEAD') return;
  const declared = request.headers['content-type'];
  if (declared === undefined) return;
  const mediaType = declared.split(';')[0]?.trim().toLowerCase();
  const path = (request.originalUrl.split('?')[0] ?? '');
  if (mediaType !== 'application/json' && !(request.method === 'POST' && ATTACHMENT_UPLOAD.test(path))) {
    throw new ApiError(415, 'json_required', 'This request must be sent as JSON.');
  }
}

/**
 * Browser identity. Every account has an e-mail address and a password: regular users are
 * created by an administrator, administrators on the host. Signing in always issues a new
 * session, kept in an HttpOnly cookie; only a hash of it is stored. A session is accepted only
 * while its account is enabled, which is checked on every request.
 */
@Injectable()
export class Sessions {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Stores a session, unless the account was disabled or given another password since the one
   * with this hash was checked: checking takes a moment, and what ends every session of the
   * account in that moment must end this one too.
   */
  private async issue(principal: Principal, passwordHash: string, maxAgeSeconds: number): Promise<IssuedSession | undefined> {
    const token = randomBytes(32).toString('base64url');
    const stored = await this.database.query(
      `insert into auth_sessions (token_hash, user_id, expires_at)
       select $1::bytea, id, now() + make_interval(secs => $3) from users
       where id = $2 and password_hash = $4 and disabled_at is null for share`,
      [hashToken(token), principal.userId, maxAgeSeconds, passwordHash],
    );
    return stored.rowCount === 1 ? { token, maxAgeSeconds, principal } : undefined;
  }

  /**
   * Checks an e-mail address and password. Takes as long for an unknown address as for a wrong
   * password, and says nothing about which it was. Every attempt is recorded; what was typed as
   * the address only when it names an account, because it can be a password in the wrong field.
   */
  async signIn(email: string, password: string): Promise<IssuedSession | undefined> {
    const address = email.trim().toLowerCase();
    const { rows } = await this.database.query<{
      id: string;
      role: Principal['role'];
      email: string;
      passwordHash: string;
      disabled: boolean;
      mustChangePassword: boolean;
    }>(
      `select id, role, email, password_hash as "passwordHash", disabled_at is not null as disabled,
              password_change_required as "mustChangePassword" from users where email = $1`,
      [address],
    );
    const [account] = rows;
    this.decoyHash ??= hashPassword(randomBytes(16).toString('hex'));
    const matches = await verifyPassword(password, account?.passwordHash ?? (await this.decoyHash));
    // A disabled account is refused only after its password was checked, and with the same
    // answer as a wrong password: the reply never says whether an address has an account.
    const session =
      account === undefined || !matches || account.disabled
        ? undefined
        : await this.issue(principalOf(account), account.passwordHash, SESSION_HOURS * 60 * 60);
    if (account === undefined || session === undefined) {
      await recordAudit(this.database, {
        actorId: null,
        action: 'sign_in_failed',
        ...(account === undefined
          ? { detail: { reason: 'unknown_address' } }
          : { target: account.email, ...(account.disabled && matches ? { detail: { reason: 'account_disabled' } } : {}) }),
      });
      return undefined;
    }
    await this.removeExpired();
    await recordAudit(this.database, { actorId: account.id, action: 'sign_in' });
    return session;
  }

  private decoyHash: Promise<string> | undefined;

  /**
   * Stands for the password an account has now, without telling anything about it. It names the
   * count of what everyone together got wrong on the account, so that count starts afresh with
   * every new password, whoever set it and in whichever process. Empty for an unknown address.
   */
  async passwordMark(email: string): Promise<string> {
    const { rows } = await this.database.query<{ mark: string }>(
      `select encode(sha256(convert_to(password_hash, 'UTF8')), 'hex') as mark from users where email = $1`,
      [email.trim().toLowerCase()],
    );
    return rows[0]?.mark ?? '';
  }

  /**
   * Whether the request comes from a browser that signed in to this account before, and which
   * one: a name for its own counter of failed sign-ins. A cookie that is made up, altered, run
   * out, or another account's finds nothing here and counts as no cookie at all. The one query
   * is the same whether or not the address has an account, and is skipped without a cookie.
   */
  async knownDevice(request: Request, email: string): Promise<string | undefined> {
    const tokens = deviceTokens(request, this.config);
    if (tokens.length === 0) return undefined;
    const { rows } = await this.database.query<{ device: string }>(
      `select encode(sign_in_devices.token_hash, 'hex') as device from sign_in_devices
       join users on users.id = sign_in_devices.user_id
       where sign_in_devices.token_hash = any($1) and users.email = $2
         and sign_in_devices.expires_at > now() and users.disabled_at is null
       order by sign_in_devices.created_at desc limit 1`,
      [tokens.map(hashToken), email.trim().toLowerCase()],
    );
    return rows[0]?.device;
  }

  /**
   * Makes the browser known to an account, right after it gave that account's password: the only
   * way to become known. Returns the cookie to send, or undefined when it could not be stored,
   * which never lets a sign-in fail. The account's oldest known browsers give way to the new one.
   */
  async rememberDevice(request: Request, userId: string): Promise<IssuedDevice | undefined> {
    const token = randomBytes(32).toString('base64url');
    try {
      await this.database.transaction(async (client) => {
        // One at a time for an account, and dated by the clock rather than by when the transaction
        // began, so that two sign-ins at once cannot keep a browser too many or drop the newest.
        await client.query('select 1 from users where id = $1 for update', [userId]);
        await client.query(
          `insert into sign_in_devices (token_hash, user_id, created_at, expires_at)
           values ($1, $2, clock_timestamp(), now() + make_interval(days => $3))`,
          [hashToken(token), userId, DEVICE_DAYS],
        );
        await client.query(
          `delete from sign_in_devices where user_id = $1 and (expires_at <= now() or token_hash not in
             (select token_hash from sign_in_devices where user_id = $1 order by created_at desc limit $2))`,
          [userId, MAX_DEVICES],
        );
      });
    } catch {
      return undefined;
    }
    // Tokens the browser holds for other accounts are kept; this account's is the newest.
    return { cookie: [token, ...deviceTokens(request, this.config)].slice(0, MAX_DEVICE_TOKENS).join('.'), maxAgeSeconds: DEVICE_DAYS * 24 * 60 * 60 };
  }

  /**
   * Deletes sessions that have run out, a bounded number at a time. They are refused whether or
   * not their row is still there; this only keeps the table from growing for ever. Called at
   * each sign-in, and never lets a sign-in fail.
   */
  async removeExpired(): Promise<number> {
    try {
      const removed = await this.database.query(
        `delete from auth_sessions where token_hash in
           (select token_hash from auth_sessions where expires_at <= now() limit $1)`,
        [EXPIRED_SESSIONS_PER_SWEEP],
      );
      return removed.rowCount ?? 0;
    } catch {
      return 0;
    }
  }

  /** Ends the session the request carries. */
  async signOut(request: Request): Promise<void> {
    const hash = sessionHash(request, this.config);
    if (hash !== undefined) {
      await this.database.query('delete from auth_sessions where token_hash = $1', [hash]);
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
         on conflict (email) do update
           set password_hash = excluded.password_hash, role = 'admin', disabled_at = null, password_change_required = false
         returning id`,
        [address, passwordHash],
      );
      const id = saved.rows[0]?.id;
      if (id === undefined) throw new Error('The account was not saved.');
      await client.query('delete from auth_sessions where user_id = $1', [id]);
      await recordAudit(client, { actorId: id, action: 'admin_account_set', target: address, detail: { signInCountCleared: true } });
    });
  }

  /**
   * Replaces the caller's own password after checking the current one, and ends every other
   * session of the account. Returns false when the current password is wrong. As with every
   * change of a password, the database then forgets the browsers the account was known on.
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
    const session = sessionHash(request, this.config) ?? null;
    const changed = await this.database.transaction(async (client) => {
      // Only in place of the password that was checked: an administrator may have set another meanwhile.
      const saved = await client.query('update users set password_hash = $2, password_change_required = false where id = $1 and password_hash = $3', [
        principal.userId,
        passwordHash,
        stored,
      ]);
      if (saved.rowCount !== 1) return false;
      await client.query('delete from auth_sessions where user_id = $1 and token_hash is distinct from $2::bytea', [principal.userId, session]);
      await recordAudit(client, { actorId: principal.userId, action: 'password_changed', detail: { signInCountCleared: true } });
      return true;
    });
    if (!changed) await recordAudit(this.database, { actorId: principal.userId, action: 'password_change_failed' });
    return changed;
  }

  async resolve(request: Request): Promise<Principal | undefined> {
    const hash = sessionHash(request, this.config);
    if (hash === undefined) return undefined;
    // The one place a session becomes an identity. An account without an e-mail address (from
    // before sign-in was required) and a disabled account have none, whatever cookie is sent.
    const { rows } = await this.database.query<Parameters<typeof principalOf>[0]>(
      `select users.id, users.role, users.email, users.password_change_required as "mustChangePassword" from auth_sessions
       join users on users.id = auth_sessions.user_id
       where auth_sessions.token_hash = $1 and auth_sessions.expires_at > now()
         and users.email is not null and users.disabled_at is null`,
      [hash],
    );
    const [row] = rows;
    return row === undefined ? undefined : principalOf(row);
  }
}

/**
 * Requires a signed-in, enabled account, and nothing more: for the one route with which an
 * account replaces a password it was handed. Every other route takes `PrincipalGuard`.
 *
 * No request may come from a page of another origin, and a state-changing one must not be something
 * an HTML form can send: see `requireOwnRequest`.
 */
@Injectable()
export class SignedInGuard implements CanActivate {
  constructor(
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.identify(context);
    return true;
  }

  protected async identify(context: ExecutionContext): Promise<Principal> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    requireOwnRequest(request, this.config);
    const principal = await this.sessions.resolve(request);
    if (principal === undefined) throw new ApiError(401, 'not_signed_in', 'A session is required.');
    request.principal = principal;
    return principal;
  }
}

/**
 * Requires a signed-in, enabled account whose password is its owner's own. An administrator
 * knows the password they hand out, so until it is replaced the account can be used for nothing.
 *
 * This is the only place that says so. It holds for streams and uploads, which pass here first,
 * and for previews: an address for one is given out by a route behind this guard and ends with
 * the session it was given to, and handing out a password ends every session of the account.
 */
@Injectable()
export class PrincipalGuard extends SignedInGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    if ((await this.identify(context)).mustChangePassword === true) {
      throw new ApiError(403, 'password_change_required', 'Choose a password of your own first: an administrator knows the one you were given.');
    }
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
