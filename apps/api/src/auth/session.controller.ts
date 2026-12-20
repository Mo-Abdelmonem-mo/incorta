import { Controller, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { type Principal, SESSION_COOKIE, Sessions } from './principal.js';

@Controller('session')
export class SessionController {
  constructor(@Inject(Sessions) private readonly sessions: Sessions) {}

  /** Returns the browser's account, creating an anonymous one on first use. */
  @Post()
  async ensure(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Principal> {
    const existing = await this.sessions.resolve(request);
    if (existing !== undefined) return existing;
    const { token, maxAgeSeconds, principal } = await this.sessions.create();
    // Local development is plain HTTP on loopback; a hosted deployment must add `Secure`.
    response.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/api',
      maxAge: maxAgeSeconds * 1000,
    });
    return principal;
  }
}
