import { createHash, randomBytes } from 'node:crypto';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';

export interface Principal {
  userId: string;
  role: 'user' | 'admin';
}

export const SESSION_COOKIE = 'incorta_session';
const SESSION_DAYS = 30;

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
 * Browser identity. There is no sign-in yet: a browser is given an anonymous account and an
 * HttpOnly cookie, and that account owns what it creates. It is enough to keep one person's
 * chats, turns and sandboxes away from another's, and it is where real sign-in plugs in later.
 */
@Injectable()
export class Sessions {
  constructor(@Inject(Database) private readonly database: Database) {}

  /** Creates an account and a session for it. The token is returned once and never stored. */
  async create(): Promise<{ token: string; maxAgeSeconds: number; principal: Principal }> {
    const token = randomBytes(32).toString('base64url');
    const maxAgeSeconds = SESSION_DAYS * 24 * 60 * 60;
    const userId = await this.database.transaction(async (client) => {
      await client.query('delete from auth_sessions where expires_at < now()');
      const user = await client.query<{ id: string }>('insert into users default values returning id');
      const id = user.rows[0]?.id;
      if (id === undefined) throw new Error('The account was not created.');
      await client.query(
        `insert into auth_sessions (token_hash, user_id, expires_at)
         values ($1, $2, now() + make_interval(secs => $3))`,
        [hashToken(token), id, maxAgeSeconds],
      );
      return id;
    });
    return { token, maxAgeSeconds, principal: { userId, role: 'user' } };
  }

  async resolve(request: Request): Promise<Principal | undefined> {
    const token = readCookie(request, SESSION_COOKIE);
    if (token === undefined || token === '') return undefined;
    const { rows } = await this.database.query<{ id: string; role: Principal['role'] }>(
      `select users.id, users.role from auth_sessions
       join users on users.id = auth_sessions.user_id
       where auth_sessions.token_hash = $1 and auth_sessions.expires_at > now()`,
      [hashToken(token)],
    );
    const [row] = rows;
    return row === undefined ? undefined : { userId: row.id, role: row.role };
  }
}

/**
 * Requires a signed-in browser on every route it guards.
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
