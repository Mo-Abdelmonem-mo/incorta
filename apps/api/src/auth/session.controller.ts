import { Body, Controller, HttpCode, Inject, type OnModuleInit, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { ApiError, parseInput } from '../common/api-error.js';
import { clientAddress, trustProxies } from '../common/client-address.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { MIN_PASSWORD_LENGTH } from './passwords.js';
import { CurrentPrincipal, type IssuedSession, type Principal, PrincipalGuard, requireOwnRequest, SESSION_COOKIE, Sessions } from './principal.js';

const signInSchema = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(1000) });
const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(1000),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(1000),
});
const QUARTER_HOUR = 15 * 60;
/** Failed sign-ins one address may make, as a multiple of what it may make on one account. */
const ADDRESS_FACTOR = 2;
/** Failed sign-ins on one account from all addresses together, as the same kind of multiple. */
const ACCOUNT_FACTOR = 10;

@Controller('session')
export class SessionController implements OnModuleInit {
  constructor(
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(HttpAdapterHost) private readonly http: HttpAdapterHost,
  ) {}

  /**
   * The sign-in limits count by client address, so the server must know which address that is
   * when a reverse proxy stands in front of it. Set here, and not only where the server is
   * started, so that every way of starting the application gets the same answer.
   */
  onModuleInit(): void {
    // Absent when the application is built without an HTTP server, as a host script may.
    const adapter = this.http.httpAdapter as HttpAdapterHost['httpAdapter'] | undefined;
    if (adapter !== undefined) trustProxies(adapter.getInstance(), this.config.trustedProxyHops);
  }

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
    const address = clientAddress(request);
    const account = email.trim().toLowerCase();
    // Three counters, each of failures only. An attempt is counted before the password is looked
    // at, so attempts made at the same moment are all counted, and given back when it was right.
    //  - what one address got wrong, on any account;
    //  - what one address got wrong on this account: the limit that refuses a guesser. It is kept
    //    per address so that someone who only knows an e-mail address cannot lock its owner out;
    //  - what all addresses together got wrong on this account, much higher: the bound on a guess
    //    spread over many addresses. Its price: someone with that many addresses can keep the
    //    owner out for the length of the window. Bounding the guess was judged the worse to lose.
    // In this order: an attempt refused by an earlier counter does not reach a later one, so one
    // address can add no more than its own limit to the account's total.
    const byAddress = `sign-in:address:${address}`;
    const byAccountAndAddress = `sign-in:account-address:${account}|${address}`;
    const byAccount = `sign-in:account:${account}`;
    this.limiter.take(byAddress, limit * ADDRESS_FACTOR, QUARTER_HOUR);
    this.limiter.take(byAccountAndAddress, limit, QUARTER_HOUR);
    this.limiter.take(byAccount, limit * ACCOUNT_FACTOR, QUARTER_HOUR);
    const session = await this.sessions.signIn(email, password);
    if (session === undefined) throw new ApiError(401, 'sign_in_failed', 'The e-mail address or password is not right.');
    // A sign-in that worked uses up nothing: someone who signs in often is not locked out. Their
    // own earlier mistakes on this account are forgotten, as before. The other two counters get
    // the one attempt back and are not emptied: signing in to one account must not buy an
    // address a fresh set of guesses at another, nor end the count of a guess spread over many.
    this.limiter.giveBack(byAddress);
    this.limiter.forget(byAccountAndAddress);
    this.limiter.giveBack(byAccount);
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

  /** These routes run before any session exists, so the checks of the guard are repeated here. */
  private requireOwnOrigin(request: Request): void {
    requireOwnRequest(request, this.config);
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
