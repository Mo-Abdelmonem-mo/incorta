import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, Param, Patch, Post, UseGuards } from '@nestjs/common';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError, parseInput } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { OpenSandboxService } from '../sandbox/opensandbox.service.js';
import { TurnsService, type TurnSummary } from '../turns/turns.service.js';
import { type Chat, ChatsService } from './chats.service.js';

const title = z.string().trim().min(1).max(200);
const createSchema = z.object({
  title: title.default('New chat'),
  agentId: z.string().max(100),
  modelId: z.string().max(100),
  profileId: z.string().max(40).nullable().optional(),
});
const renameSchema = z.object({ title });
// Strict, so a body that mixes a title with half a selection is refused rather than half applied.
const updateSchema = z.union([renameSchema.strict(), z.object({ agentId: z.string().max(100), modelId: z.string().max(100) }).strict()]);

@Controller('chats')
@UseGuards(PrincipalGuard)
export class ChatsController {
  private readonly logger = new Logger(ChatsController.name);

  constructor(
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(TurnsService) private readonly turns: TurnsService,
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly database: Database,
  ) {}

  /**
   * Creates a chat. An account may create only so many a minute and hold only so many at once:
   * each is a row for ever and, once used, a sandbox and a saved workspace.
   */
  @Post()
  async create(@CurrentPrincipal() principal: Principal, @Body() body: unknown): Promise<Chat> {
    const input = parseInput(createSchema, body);
    this.limiter.take(`chats:${principal.userId}`, this.config.rateLimits.chatsPerMinute, 60);
    // Counted just before the insert and not with it, so requests made at the same moment can
    // pass together. The rate limit above bounds by how much.
    const held = await this.database.query<{ count: number }>('select count(*)::int as count from chats where owner_id = $1', [principal.userId]);
    if ((held.rows[0]?.count ?? 0) >= this.config.userLimits.chats) {
      throw new ApiError(429, 'too_many_chats', 'This account has as many chats as it may hold. Delete some to start a new one.');
    }
    return this.chats.create(principal, input);
  }

  @Get()
  list(@CurrentPrincipal() principal: Principal): Promise<Chat[]> {
    return this.chats.list(principal);
  }

  @Get(':chatId')
  async open(
    @CurrentPrincipal() principal: Principal,
    @Param('chatId') chatId: string,
  ): Promise<{ chat: Chat; messages: UIMessage[]; activeTurn: TurnSummary | null }> {
    const chat = await this.chats.get(principal, chatId);
    const [messages, activeTurn] = await Promise.all([
      this.chats.messages(principal, chatId),
      this.turns.activeTurn(principal, chatId),
    ]);
    return { chat, messages, activeTurn: activeTurn ?? null };
  }

  /** Renames the chat, or changes the agent and model its next turn runs with. One of the two per request. */
  @Patch(':chatId')
  update(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string, @Body() body: unknown): Promise<Chat> {
    const input = parseInput(updateSchema, body);
    return 'title' in input ? this.chats.rename(principal, chatId, input.title) : this.chats.switchSelection(principal, chatId, input);
  }

  /**
   * Deletes the chat, stops its turn, then releases its sandbox. The row goes first so that no
   * new turn can start on the chat while the running one is being stopped.
   */
  @Delete(':chatId')
  @HttpCode(204)
  async delete(@CurrentPrincipal() principal: Principal, @Param('chatId') chatId: string): Promise<void> {
    const { sandboxId } = await this.chats.delete(principal, chatId);
    await this.turns.stopChat(chatId);
    if (sandboxId === null) return;
    try {
      await this.sandboxes.destroy(sandboxId);
    } catch {
      // The chat is gone either way. The sandbox's own expiry removes it if this did not.
      this.logger.warn(`Sandbox ${sandboxId} could not be destroyed and will expire on its own.`);
    }
  }
}
