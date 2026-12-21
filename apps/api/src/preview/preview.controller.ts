import { createHash } from 'node:crypto';
import { Controller, Header, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentPrincipal, type Principal, PrincipalGuard, SESSION_COOKIE } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { PreviewGateway, type PreviewSession } from './preview-gateway.js';

/**
 * The stored form of the session the request carries: the same hash `auth_sessions` keeps.
 * The preview is tied to this one session, so signing out ends it.
 */
function sessionHash(request: Request): Buffer | undefined {
  for (const pair of (request.headers.cookie ?? '').split(';')) {
    const [key, ...value] = pair.trim().split('=');
    if (key === SESSION_COOKIE && value.join('=') !== '') return createHash('sha256').update(value.join('=')).digest();
  }
  return undefined;
}

@Controller('chats/:chatId')
@UseGuards(PrincipalGuard)
export class PreviewController {
  constructor(
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(PreviewGateway) private readonly gateway: PreviewGateway,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  /**
   * Where the chat's owner loads its preview from, for the next few minutes. The browser asks
   * again while the preview is open. Someone else's chat is reported like a missing one.
   */
  @Post('preview-session')
  @HttpCode(200)
  // The answer is the capability: no cache, of the browser or in between, keeps a copy.
  @Header('Cache-Control', 'no-store')
  async open(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string, @Req() request: Request): Promise<PreviewSession> {
    this.limiter.take(`preview-session:${principal.userId}`, 120, 60);
    const chat = await this.chats.get(principal, chatId);
    const hash = sessionHash(request);
    if (hash === undefined) throw new ApiError(401, 'not_signed_in', 'A session is required.');
    return this.gateway.issue({ chatId: chat.id, userId: principal.userId, sessionHash: hash });
  }
}
