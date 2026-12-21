import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, Param, Patch, Post, UseGuards } from '@nestjs/common';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { parseInput } from '../common/api-error.js';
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
  ) {}

  @Post()
  create(@CurrentPrincipal() principal: Principal, @Body() body: unknown): Promise<Chat> {
    return this.chats.create(principal, parseInput(createSchema, body));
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
