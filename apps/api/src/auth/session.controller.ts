import { Body, Controller, HttpCode, Inject, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { ApiError, parseInput } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { MIN_PASSWORD_LENGTH } from './passwords.js';
import { CurrentPrincipal, type IssuedSession, type Principal, PrincipalGuard, SESSION_COOKIE, Sessions } from './principal.js';

const signInSchema = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(1000) });
const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(1000),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(1000),
});
const QUARTER_HOUR = 15 * 60;

@Controller('session')
export class SessionController {
  constructor(
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Says who the browser is signed in as. 401 when it is not: no account is ever created here. */
  @Post()
  @HttpCode(200)
  async current(@Req() request: Request): Promise<Principal> {
    this.requireOwnOrigin(request);
    const existing = await this.sessions.resolve(request);
    if (existing === undefined) throw new ApiError(401, 'not_signed_in', 'Sign in to continue.');
    return existing;
  }

  /** Signs in. The browser gets a new session, never an upgraded one. */
  @Post('sign-in')
  @HttpCode(200)
  async signIn(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: Response): Promise<Principal> {
    this.requireOwnOrigin(request);
    const { email, password } = parseInput(signInSchema, body);
    const limit = this.config.rateLimits.signInsPerQuarterHour;
    // Counted before the password is looked at, for the address and for whoever is asking.
    this.limiter.take(`sign-in:address:${request.ip ?? ''}`, limit * 2, QUARTER_HOUR);
    const account = `sign-in:account:${email.trim().toLowerCase()}`;
    this.limiter.take(account, limit, QUARTER_HOUR);
    const session = await this.sessions.signIn(email, password);
    if (session === undefined) throw new ApiError(401, 'sign_in_failed', 'The e-mail address or password is not right.');
    // Only failures count against the account, so an administrator who signs in often is not locked out.
    this.limiter.forget(account);
    await this.sessions.signOut(request);
    return this.setCookie(response, session);
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    this.requireOwnOrigin(request);
    await this.sessions.signOut(request);
    response.clearCookie(SESSION_COOKIE, this.cookieOptions());
  }

  /** Changes the caller's own password. Their other sessions end; this one continues. */
  @Put('password')
  @HttpCode(204)
  @UseGuards(PrincipalGuard)
  async changePassword(@Req() request: Request, @CurrentPrincipal() principal: Principal, @Body() body: unknown): Promise<void> {
    const { currentPassword, newPassword } = parseInput(passwordSchema, body);
    this.limiter.take(`password:${principal.userId}`, this.config.rateLimits.signInsPerQuarterHour, QUARTER_HOUR);
    if (!(await this.sessions.changePassword(request, principal, currentPassword, newPassword))) {
      throw new ApiError(403, 'password_not_right', 'The current password is not right.');
    }
    this.limiter.forget(`password:${principal.userId}`);
  }

  /** These routes run before any session exists, so the origin check of the guard is repeated here. */
  private requireOwnOrigin(request: Request): void {
    const origin = request.headers.origin;
    if (origin !== undefined && !this.config.webOrigins.includes(origin)) {
      throw new ApiError(403, 'origin_not_allowed', 'This origin may not call the API.');
    }
  }

  /** `Secure` whenever the app is served over HTTPS; local development is plain HTTP on loopback. */
  private cookieOptions(): CookieOptions {
    return { httpOnly: true, sameSite: 'strict', path: '/api', secure: this.config.secureCookies };
  }

  private setCookie(response: Response, session: IssuedSession): Principal {
    response.cookie(SESSION_COOKIE, session.token, { ...this.cookieOptions(), maxAge: session.maxAgeSeconds * 1000 });
    return session.principal;
  }
}
