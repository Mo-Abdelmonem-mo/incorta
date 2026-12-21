import { Body, Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { ApiError, parseInput } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { type IssuedSession, type Principal, SESSION_COOKIE, Sessions } from './principal.js';

const signInSchema = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(1000) });
const QUARTER_HOUR = 15 * 60;

@Controller('session')
export class SessionController {
  constructor(
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Returns the browser's account, creating an anonymous one on first use. */
  @Post()
  async ensure(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<Principal> {
    // Another page (a preview, for one) must not be able to create accounts in a loop.
    this.requireOwnOrigin(request);
    const existing = await this.sessions.resolve(request);
    if (existing !== undefined) return existing;
    this.limiter.take(`session:${request.ip ?? ''}`, this.config.rateLimits.sessionsPerMinute, 60);
    return this.setCookie(response, await this.sessions.create());
  }

  /** Signs in to an account that has a password. The browser gets a new session, never an upgraded one. */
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
