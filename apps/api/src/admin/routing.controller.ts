import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { type AgentCapabilities, AGENTS, CAPABILITIES, MODELS, PROVIDERS } from '../agents/catalog.js';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError, parseInput } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { PROFILE_IDS, SettingsService } from '../settings/settings.service.js';
import { Availability, availabilityKey, type AvailabilityView } from '../turns/availability.js';
import {
  type Breaker,
  MAX_FALLBACKS,
  MAX_RETRIES,
  OPERATION_IDS,
  type OperationId,
  OPERATIONS,
  OUTPUT_TOKEN_BOUNDS,
  type Route,
} from '../turns/routing.js';
import { TurnsService } from '../turns/turns.service.js';
import { recordAudit } from './audit.js';

export interface RoutingView {
  /** Every operation that makes a model request of its own. There are no others. */
  operations: Array<{ id: OperationId; label: string; description: string }>;
  routes: Record<OperationId, Route>;
  breaker: Breaker;
  /** What each agent's adapter passes on to the provider. A setting outside it is refused. */
  capabilities: Record<string, AgentCapabilities>;
  pairs: Array<{ agentId: string; agentLabel: string; modelId: string; modelLabel: string; providerId: string; enabled: boolean; configured: boolean }>;
  availability: AvailabilityView[];
  bounds: { maxTurnSeconds: number; outputTokens: { min: number; max: number }; maxFallbacks: number; maxRetries: number };
}

const previewSchema = z.object({
  operation: z.enum(OPERATION_IDS),
  agentId: z.string().min(1).max(100),
  modelId: z.string().min(1).max(100),
  profileId: z.enum(PROFILE_IDS).nullable().default(null),
});
const resetSchema = z.object({ key: z.string().min(3).max(120) });

/** Model routing in the control center. Both guards run on every route; every change is audited. */
@Controller('admin/routing')
@UseGuards(PrincipalGuard, AdminGuard)
export class RoutingController {
  constructor(
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(Availability) private readonly availability: Availability,
    @Inject(TurnsService) private readonly turns: TurnsService,
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ProviderRegistry) private readonly providerRegistry: ProviderRegistry,
  ) {}

  @Get()
  async view(): Promise<RoutingView> {
    const settings = await this.settings.read();
    const pairs = MODELS.flatMap((model) =>
      model.agents.map((agentId) => ({
        agentId,
        agentLabel: AGENTS[agentId].label,
        modelId: model.id,
        modelLabel: model.label,
        providerId: model.provider,
        enabled: this.settings.offered(settings, agentId, model.id) !== undefined,
        configured: this.providerRegistry.apiKey(model.provider) !== undefined,
      })),
    );
    return {
      operations: OPERATION_IDS.map((id) => ({ id, ...OPERATIONS[id] })),
      routes: settings.routing.routes,
      breaker: settings.routing.breaker,
      capabilities: CAPABILITIES,
      pairs,
      availability: this.availability.view(MODELS.map((model) => availabilityKey(model.provider, model.id)), settings.routing.breaker),
      bounds: {
        maxTurnSeconds: settings.limits.maxTurnSeconds,
        outputTokens: OUTPUT_TOKEN_BOUNDS,
        maxFallbacks: MAX_FALLBACKS,
        maxRetries: MAX_RETRIES,
      },
    };
  }

  @Put('routes/:operation')
  async setRoute(@CurrentPrincipal() actor: Principal, @Param('operation') operation: string, @Body() body: unknown): Promise<RoutingView> {
    const id = OPERATION_IDS.find((candidate) => candidate === operation);
    if (id === undefined) throw new ApiError(404, 'operation_not_found', 'That operation does not exist.');
    await this.settings.setRoute(actor, id, body);
    return this.view();
  }

  @Put('breaker')
  async setBreaker(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<RoutingView> {
    await this.settings.setBreaker(actor, body);
    return this.view();
  }

  /** Forgets what was seen of one model, so it is tried again at once. */
  @Post('availability/reset')
  @HttpCode(204)
  async reset(@CurrentPrincipal() actor: Principal, @Body() body: unknown): Promise<void> {
    const { key } = parseInput(resetSchema, body);
    if (!MODELS.some((model) => availabilityKey(PROVIDERS[model.provider].id, model.id) === key)) {
      throw new ApiError(404, 'model_not_found', 'That model does not exist.');
    }
    this.availability.reset(key);
    await recordAudit(this.database, { actorId: actor.userId, action: 'availability_reset', target: key });
  }

  /** What a turn would run on right now and with which settings. Starts nothing and asks no model. */
  @Post('preview')
  @HttpCode(200)
  preview(@Body() body: unknown): ReturnType<TurnsService['preview']> {
    const { operation, agentId, modelId, profileId } = parseInput(previewSchema, body);
    return this.turns.preview(operation, agentId, modelId, profileId);
  }
}
