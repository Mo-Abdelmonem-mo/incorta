import { Body, Controller, Get, HttpCode, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import { UI_MESSAGE_STREAM_HEADERS } from 'ai';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { parseInput } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { MAX_ATTACHMENTS_PER_MESSAGE, TurnsService, type TurnUsage } from './turns.service.js';

const MAX_PROMPT_CHARS = 20_000;
const KEEP_ALIVE_MS = 1000;

const sendSchema = z.object({
  message: z.object({
    // Chosen by the client. It doubles as the idempotency key of the request.
    id: z.string().min(1).max(100),
    text: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
    attachmentIds: z.array(z.uuid()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  }),
});
const answerSchema = z.object({ toolCallId: z.string().min(1).max(200), output: z.unknown() });

@Controller('chats/:chatId')
@UseGuards(PrincipalGuard)
export class TurnsController {
  constructor(
    @Inject(TurnsService) private readonly turns: TurnsService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Sends a message and streams the agent's turn as an AI SDK UI message stream. */
  @Post('turns')
  async send(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Body() body: unknown,
    @Res() response: Response,
  ): Promise<void> {
    const { message } = parseInput(sendSchema, body);
    this.limiter.take(`turns:${principal.userId}`, this.config.rateLimits.turnsPerMinute, 60);
    const turn = await this.turns.start(principal, chatId, message);
    await this.stream(turn.id, response);
  }

  /** What each turn of this chat used and how long it took. */
  @Get('turns')
  usage(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string): Promise<TurnUsage[]> {
    return this.turns.usage(principal, chatId);
  }

  /** Rejoins the turn the chat is running, from its beginning. 204 when nothing is running. */
  @Get('stream')
  async resume(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Res() response: Response,
  ): Promise<void> {
    const turn = await this.turns.activeTurn(principal, chatId);
    if (turn === undefined) {
      response.status(204).end();
      return;
    }
    await this.stream(turn.id, response);
  }

  @Post('turns/:turnId/stop')
  @HttpCode(204)
  stop(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string, @Param('turnId') turnId: string): Promise<void> {
    return this.turns.stop(principal, chatId, turnId);
  }

  @Post('turns/:turnId/answer')
  @HttpCode(204)
  answer(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
    @Param('turnId') turnId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { toolCallId, output } = parseInput(answerSchema, body);
    return this.turns.answer(principal, chatId, turnId, { toolCallId, output });
  }

  private async stream(turnId: string, response: Response): Promise<void> {
    const disconnected = new AbortController();
    response.on('close', () => {
      disconnected.abort();
    });
    response.writeHead(200, { ...UI_MESSAGE_STREAM_HEADERS, 'x-turn-id': turnId });
    // A comment line, ignored by event-stream readers. Something between the API and some
    // browsers holds back a response that goes quiet (seen with Edge and Chrome while a turn
    // waited for an answer); a steady trickle keeps what was already sent moving.
    const keepAlive = setInterval(() => {
      response.write(': keep-alive\n\n');
    }, KEEP_ALIVE_MS);
    try {
      for await (const chunk of this.turns.read(turnId, disconnected.signal)) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      response.write('data: [DONE]\n\n');
    } catch {
      // The log became unreadable mid-stream. The turn itself decides what happens to it;
      // this connection just ends, and the client reloads the chat to see the saved result.
    } finally {
      clearInterval(keepAlive);
      response.end();
    }
  }
}
