import { Body, Controller, HttpCode, Inject, type OnModuleInit, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { ApiError, parseInput } from '../common/api-error.js';
import { clientAddress, trustProxies } from '../common/client-address.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { MIN_PASSWORD_LENGTH } from './passwords.js';
import {
  CurrentPrincipal,
  deviceCookie,
  type IssuedDevice,
  type IssuedSession,
  type Principal,
  requireOwnRequest,
  sessionCookie,
  Sessions,
  SignedInGuard,
} from './principal.js';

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
    // A browser that signed in to this account before shows a cookie it was given then. What it
    // gets wrong is held against that browser alone and against none of the counters below, so
    // strangers who use those up do not keep the owner out of a browser they have used. The
    // counter is strict: a browser past its limit is refused for the rest of the window, right
    // password or not, and a sign-in that works takes back its own attempt only, so a cookie
    // that was stolen is worth one limit of guesses in a window whatever its owner does. An
    // account keeps `MAX_DEVICES` such browsers, a browser becomes one only by giving the right
    // password, and all are forgotten when the password changes or the account is disabled.
    const device = await this.sessions.knownDevice(request, account);
    if (device !== undefined) {
      const byDevice = `sign-in:device:${device}`;
      this.limiter.take(byDevice, limit, QUARTER_HOUR);
      const known = await this.sessions.signIn(email, password);
      if (known === undefined) throw new ApiError(401, 'sign_in_failed', 'The e-mail address or password is not right.');
      this.limiter.giveBack(byDevice);
      await this.sessions.signOut(request);
      return this.setCookie(response, known);
    }
    // Every other browser: three counters, each of failures only. An attempt is counted before
    // the password is looked at, so attempts made at the same moment are all counted, and given
    // back when it was right.
    //  - what one address got wrong, on any account;
    //  - what one address got wrong on this account: the limit that refuses a guesser. It is kept
    //    per address so that someone who only knows an e-mail address cannot lock its owner out;
    //  - what all addresses together got wrong on this account since its password was set, much
    //    higher: the bound on a guess spread over many addresses. Its price: someone with that many addresses can keep the
    //    owner out of every browser the account is not known on, a new one included, for the
    //    length of the window. Bounding the guess was judged the worse to lose. A new password,
    //    from an administrator or the host command, ends it: the count is of guesses at the old one.
    // In this order: an attempt refused by an earlier counter does not reach a later one, so one
    // address can add no more than its own limit to the account's total. Together with the known
    // browsers, the guesses at one password of an account in one window are at most `limit` times
    // `ACCOUNT_FACTOR`, plus `limit` for each stolen cookie, of which there are at most `MAX_DEVICES`.
    const byAddress = `sign-in:address:${address}`;
    const byAccountAndAddress = `sign-in:account-address:${account}|${address}`;
    this.limiter.take(byAddress, limit * ADDRESS_FACTOR, QUARTER_HOUR);
    this.limiter.take(byAccountAndAddress, limit, QUARTER_HOUR);
    const byAccount = `sign-in:account:${account}|${await this.sessions.passwordMark(account)}`;
    try {
      this.limiter.take(byAccount, limit * ACCOUNT_FACTOR, QUARTER_HOUR);
    } catch (error) {
      // No password was looked at, so this address got nothing wrong: an owner who kept trying
      // while strangers held the account is not refused for that once the account is free again.
      this.limiter.giveBack(byAddress);
      this.limiter.giveBack(byAccountAndAddress);
      throw error;
    }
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
    const principal = this.setCookie(response, session);
    this.setDeviceCookie(response, await this.sessions.rememberDevice(request, principal.userId));
    return principal;
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    this.requireOwnOrigin(request);
    await this.sessions.signOut(request);
    response.clearCookie(sessionCookie(this.config), this.cookieOptions());
  }

  /**
   * Changes the caller's own password. Their other sessions end; this one continues. Every
   * browser the account was known on is forgotten; this one, which just gave the right
   * password, is made known again. The one thing, besides signing out, that an account can do
   * with a password it was handed; the same password again would leave it known to others.
   */
  @Put('password')
  @HttpCode(204)
  @UseGuards(SignedInGuard)
  async changePassword(
    @Req() request: Request,
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const { currentPassword, newPassword } = parseInput(passwordSchema, body);
    if (currentPassword.normalize('NFKC') === newPassword.normalize('NFKC')) {
      throw new ApiError(422, 'password_unchanged', 'The new password must differ from the current one.');
    }
    this.limiter.take(`password:${principal.userId}`, this.config.rateLimits.signInsPerQuarterHour, QUARTER_HOUR);
    if (!(await this.sessions.changePassword(request, principal, currentPassword, newPassword))) {
      throw new ApiError(403, 'password_not_right', 'The current password is not right.');
    }
    this.limiter.forget(`password:${principal.userId}`);
    this.setDeviceCookie(response, await this.sessions.rememberDevice(request, principal.userId));
  }

  /** These routes run before any session exists, so the checks of the guard are repeated here. */
  private requireOwnOrigin(request: Request): void {
    requireOwnRequest(request, this.config);
  }

  /** `Secure`, and for the whole host as its name then requires, whenever the app is served over HTTPS. Local development is plain HTTP on loopback. */
  private cookieOptions(): CookieOptions {
    return { httpOnly: true, sameSite: 'strict', path: this.config.secureCookies ? '/' : '/api', secure: this.config.secureCookies };
  }

  private setCookie(response: Response, session: IssuedSession): Principal {
    response.cookie(sessionCookie(this.config), session.token, { ...this.cookieOptions(), maxAge: session.maxAgeSeconds * 1000 });
    return session.principal;
  }

  /**
   * Sent after the session cookie, never in its place, and only to the routes that read it. It
   * is not cleared at sign-out: the browser stays known for the next sign-in.
   */
  private setDeviceCookie(response: Response, device: IssuedDevice | undefined): void {
    if (device === undefined) return;
    response.cookie(deviceCookie(this.config), device.cookie, { ...this.cookieOptions(), ...(this.config.secureCookies ? {} : { path: '/api/session' }), maxAge: device.maxAgeSeconds * 1000 });
  }
}
