import { Body, Controller, Get, HttpCode, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import { UI_MESSAGE_STREAM_HEADERS } from 'ai';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError, parseInput } from '../common/api-error.js';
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

  /**
   * How many connections of each account are following a turn right now. Each one holds a Redis
   * connection of its own for as long as it lasts, so an account may have only so many.
   */
  private readonly readers = new Map<string, number>();

  private refuseWhenFull(userId: string): void {
    if ((this.readers.get(userId) ?? 0) >= this.config.userLimits.streamReaders) {
      throw new ApiError(429, 'too_many_streams', 'Too many connections of this account are following turns. Close some and try again.');
    }
  }

  /** Counts one more reader of the account. The returned function gives the place back, once. */
  private countReader(userId: string): () => void {
    this.readers.set(userId, (this.readers.get(userId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.readers.get(userId) ?? 1) - 1;
      if (left > 0) this.readers.set(userId, left);
      else this.readers.delete(userId);
    };
  }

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
    // Refused only before the turn is started: one that started and could not be followed would
    // run unseen. Sends made at the same moment can so pass together, by no more than the turns
    // that may start at once.
    this.refuseWhenFull(principal.userId);
    const turn = await this.turns.start(principal, chatId, message);
    await this.stream(turn.id, response, this.countReader(principal.userId));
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
    // Checked and counted in one step, with nothing awaited in between.
    this.refuseWhenFull(principal.userId);
    await this.stream(turn.id, response, this.countReader(principal.userId));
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

  /**
   * `release` gives back the reader's place. It is called however this ends: the turn finished,
   * the client went away, or the log could not be read.
   */
  private async stream(turnId: string, response: Response, release: () => void): Promise<void> {
    const disconnected = new AbortController();
    let keepAlive: NodeJS.Timeout | undefined;
    try {
      response.on('close', () => {
        disconnected.abort();
      });
      response.writeHead(200, { ...UI_MESSAGE_STREAM_HEADERS, 'x-turn-id': turnId });
      // A comment line, ignored by event-stream readers. Something between the API and some
      // browsers holds back a response that goes quiet (seen with Edge and Chrome while a turn
      // waited for an answer); a steady trickle keeps what was already sent moving.
      keepAlive = setInterval(() => {
        response.write(': keep-alive\n\n');
      }, KEEP_ALIVE_MS);
      for await (const chunk of this.turns.read(turnId, disconnected.signal)) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      response.write('data: [DONE]\n\n');
    } catch {
      // The log became unreadable mid-stream. The turn itself decides what happens to it;
      // this connection just ends, and the client reloads the chat to see the saved result.
    } finally {
      release();
      clearInterval(keepAlive);
      response.end();
    }
  }
}
