import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { PrincipalGuard } from '../auth/principal.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { PROFILE_IDS, type ProfileId, type Settings, SettingsService } from '../settings/settings.service.js';
import { routeAllows } from '../turns/routing.js';
import { type AgentSelection, AGENTS, MODELS, PROVIDERS } from './catalog.js';

interface AgentOption {
  id: string;
  label: string;
  models: Array<{ id: string; label: string; provider: string; available: boolean }>;
}

interface ProfileOption {
  id: ProfileId;
  agentId: string;
  modelId: string;
  /** The effort the profile's chats run with. Null: the agent's default. */
  effort: string | null;
  available: boolean;
}

@Controller('agents')
@UseGuards(PrincipalGuard)
export class AgentsController {
  constructor(
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  /**
   * What a user may choose for a new chat: the catalog without what an administrator has taken
   * out of use. `available` says only whether the provider is configured.
   */
  @Get()
  async list(): Promise<AgentOption[]> {
    const settings = await this.settings.read();
    return Object.values(AGENTS).map((agent) => ({
      id: agent.id,
      label: agent.label,
      models: MODELS.filter((model) => this.offered(settings, agent.id, model.id) !== undefined).map((model) => ({
        id: model.id,
        label: model.label,
        provider: PROVIDERS[model.provider].label,
        available: this.providers.apiKey(model.provider) !== undefined,
      })),
    }));
  }

  /** The presets an administrator maintains, as shortcuts to an agent and a model. */
  @Get('profiles')
  async profiles(): Promise<ProfileOption[]> {
    const settings = await this.settings.read();
    return PROFILE_IDS.flatMap((id) => {
      const { agentId, modelId, effort } = settings.profiles[id];
      const selection = this.offered(settings, agentId, modelId);
      if (selection === undefined) return [];
      return [{ id, agentId, modelId, effort, available: this.providers.apiKey(selection.provider.id) !== undefined }];
    });
  }

  /** The agent and model a new chat starts with until the user picks another, if an administrator set one that is still offered. */
  @Get('default')
  async primary(): Promise<{ primary: { agentId: string; modelId: string } | null }> {
    const settings = await this.settings.read();
    const primary = settings.routing.routes.chat.primary;
    if (primary === null || this.offered(settings, primary.agentId, primary.modelId) === undefined) return { primary: null };
    return { primary };
  }

  /** Offered for a chat: defined, not switched off, and inside what the chat route allows. */
  private offered(settings: Settings, agentId: string, modelId: string): AgentSelection | undefined {
    const selection = this.settings.offered(settings, agentId, modelId);
    return selection !== undefined && routeAllows(settings.routing.routes.chat, selection) ? selection : undefined;
  }
}
