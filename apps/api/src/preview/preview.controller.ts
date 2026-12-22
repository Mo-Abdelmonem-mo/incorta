import { Controller, Header, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentPrincipal, type Principal, PrincipalGuard, sessionHash } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PreviewGateway, type PreviewSession } from './preview-gateway.js';

@Controller('chats/:chatId')
@UseGuards(PrincipalGuard)
export class PreviewController {
  constructor(
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(PreviewGateway) private readonly gateway: PreviewGateway,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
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
    // The preview is tied to this one session, so signing out ends it.
    const hash = sessionHash(request, this.config);
    if (hash === undefined) throw new ApiError(401, 'not_signed_in', 'A session is required.');
    return this.gateway.issue({ chatId: chat.id, userId: principal.userId, sessionHash: hash });
  }
}
