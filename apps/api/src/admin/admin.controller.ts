import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { type Chat, ChatsService } from '../chats/chats.service.js';
import { ApiError, parseInput } from '../common/api-error.js';
import { Database } from '../database/database.js';
import { PROFILE_IDS, type PromptVersion, SettingsService } from '../settings/settings.service.js';
import { SandboxPool } from '../sandbox/sandbox-pool.js';
import { OUTPUT_TOKEN_BOUNDS } from '../turns/routing.js';
import { TurnsService } from '../turns/turns.service.js';
import {
  AdminService,
  type AuditRecord,
  type CatalogView,
  type ChatUsagePage,
  type LimitsView,
  type SeriesView,
  type Overview,
  type TurnRecord,
} from './admin.service.js';
import { recordAudit } from './audit.js';

const id = z.string().min(1).max(100);
const overviewQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
const accessSchema = z.object({ agentId: id, modelId: id, enabled: z.boolean() });
const profileSchema = z.object({
  agentId: id,
  modelId: id,
  effort: z.string().min(1).max(20).nullable().default(null),
  maxOutputTokens: z.number().int().min(OUTPUT_TOKEN_BOUNDS.min).max(OUTPUT_TOKEN_BOUNDS.max).nullable().default(null),
});
const promptSchema = z.object({ body: z.string().trim().min(1).max(8000), note: z.string().trim().max(200).default('') });
const activeSchema = z.object({ version: z.number().int().positive().nullable() });
const pauseSchema = z.object({ paused: z.boolean() });
const playgroundSchema = z.object({
  agentId: id,
  modelId: id,
  promptVersion: z.number().int().positive().nullable().default(null),
  profileId: z.enum(PROFILE_IDS).nullable().default(null),
});
const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  before: z.coerce.number().int().positive().optional(),
});
const chatUsageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const seriesQuery = z.object({ window: z.enum(['days', 'hours']).default('days') });
const UUID =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The control center. Both guards run on every route: a session is required, and its account
 * must be an administrator. Every change is written to the audit log by whatever makes it.
 */
@Controller('admin')
@UseGuards(PrincipalGuard, AdminGuard)
export class AdminController {
  constructor(
    @Inject(AdminService) private readonly admin: AdminService,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(TurnsService) private readonly turns: TurnsService,
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(Database) private readonly database: Database,
    @Inject(SandboxPool) private readonly pool: SandboxPool,
  ) {}

  @Get('overview')
  overview(@Query() query: unknown): Promise<Overview> {
    return this.admin.overview(parseInput(overviewQuery, query).days);
  }

  @Get('catalog')
  catalog(): Promise<CatalogView> {
    return this.admin.catalog();
  }

  /** Takes an agent and model pair out of use, or puts it back. Running turns are not affected. */
  @Put('access')
  async setAccess(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<CatalogView> {
    const { agentId, modelId, enabled } = parseInput(accessSchema, body);
    await this.settings.setPairEnabled(actor, agentId, modelId, enabled);
    return this.admin.catalog();
  }

  @Put('profiles/:profileId')
  async setProfile(
    @CurrentPrincipal() actor: Principal,
    @Param('profileId') profileId: string,
    @Body() body: unknown,
  ): Promise<CatalogView> {
    const profile = PROFILE_IDS.find((candidate) => candidate === profileId);
    if (profile === undefined) throw new ApiError(404, 'profile_not_found', 'That profile does not exist.');
    await this.settings.setProfile(actor, profile, parseInput(profileSchema, body));
    return this.admin.catalog();
  }

  @Get('prompts')
  async prompts(): Promise<{ versions: PromptVersion[]; activeVersion: number | null }> {
    const [versions, settings] = await Promise.all([this.settings.prompts(), this.settings.read()]);
    return { versions, activeVersion: settings.activePromptVersion };
  }

  @Post('prompts')
  createPrompt(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<PromptVersion> {
    const { body: text, note } = parseInput(promptSchema, body);
    return this.settings.createPrompt(actor, text, note);
  }

  /** Chooses the version new turns use; an older version restores it, null removes the added instructions. */
  @Put('prompts/active')
  async activatePrompt(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<{ activeVersion: number | null }> {
    const settings = await this.settings.activatePrompt(actor, parseInput(activeSchema, body).version);
    return { activeVersion: settings.activePromptVersion };
  }

  @Get('limits')
  limits(): Promise<LimitsView> {
    return this.admin.limits();
  }

  @Put('limits')
  async setLimits(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<LimitsView> {
    await this.settings.setLimits(actor, body);
    return this.admin.limits();
  }

  /** Stops new turns from starting, or allows them again. Running turns continue. */
  @Put('pause')
  async pause(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<LimitsView> {
    const { paused } = parseInput(pauseSchema, body);
    await this.settings.setPaused(actor, paused);
    // Allowing turns again is also what lets the warm pool fill after an emergency stop.
    if (!paused) this.pool.allow();
    return this.admin.limits();
  }

  /**
   * Emergency stop: no new turn may start, then every running turn is stopped. Each stopped
   * turn's credential is withdrawn as it ends. New turns stay paused until an administrator
   * resumes them.
   */
  @Post('emergency-stop')
  @HttpCode(200)
  async emergencyStop(@CurrentPrincipal() actor: Principal): Promise<{ stopped: number }> {
    // Running turns are stopped whether or not the pause could be saved: stopping must not
    // depend on a write that can fail.
    const paused = await this.settings.setPaused(actor, true).then(() => true, () => false);
    const stopped = await this.turns.stopAll();
    // Idle sandboxes run nothing and hold no credential; they are removed all the same, and
    // none is made until an administrator allows turns again.
    await this.pool.drain().catch(() => undefined);
    await recordAudit(this.database, { actorId: actor.userId, action: 'emergency_stop', detail: { stopped, paused } });
    if (!paused) {
      throw new ApiError(503, 'pause_not_saved', `${stopped} running turn(s) were stopped, but the pause could not be saved: new turns can still start.`);
    }
    return { stopped };
  }

  @Post('turns/:turnId/stop')
  @HttpCode(204)
  async stopTurn(@CurrentPrincipal() actor: Principal, @Param('turnId') turnId: string): Promise<void> {
    if (!UUID.test(turnId) || !(await this.turns.stopAny(turnId))) {
      throw new ApiError(404, 'turn_not_running', 'That turn is not running.');
    }
    await recordAudit(this.database, { actorId: actor.userId, action: 'turn_stopped', target: turnId });
  }

  /**
   * Starts a trial chat owned by the administrator. It runs through the same turn lifecycle,
   * limits and reservation as any chat; the prompt version can differ, and a profile can be tried.
   */
  @Post('playground')
  async createPlayground(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<Chat> {
    const { agentId, modelId, promptVersion, profileId } = parseInput(playgroundSchema, body);
    if (promptVersion !== null) await this.settings.promptBody(promptVersion);
    const chat = await this.chats.create(actor, { title: 'Playground', agentId, modelId, profileId }, { promptVersion });
    await recordAudit(this.database, {
      actorId: actor.userId,
      action: 'playground_started',
      target: chat.id,
      detail: { agentId, modelId, promptVersion, profileId },
    });
    return chat;
  }

  @Get('playground')
  playgroundRuns(@CurrentPrincipal() actor: Principal): Promise<TurnRecord[]> {
    return this.admin.playgroundRuns(actor.userId);
  }

  /** Usage totals per chat, most recently active first. Ids and numbers only. */
  @Get('usage/chats')
  chatUsage(@Query() query: unknown): Promise<ChatUsagePage> {
    const { limit, offset } = parseInput(chatUsageQuery, query);
    return this.admin.chatUsage(limit, offset);
  }

  /** What the Overview's charts draw: the last 14 days by day, or the last 24 hours by hour. */
  @Get('series')
  series(@Query() query: unknown): Promise<SeriesView> {
    return this.admin.series(parseInput(seriesQuery, query).window);
  }

  @Get('audit')
  audit(@Query() query: unknown): Promise<AuditRecord[]> {
    const { limit, before } = parseInput(auditQuery, query);
    return this.admin.audit(limit, before);
  }
}
