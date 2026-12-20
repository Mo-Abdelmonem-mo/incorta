import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { PrincipalGuard } from '../auth/principal.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { AGENTS, MODELS, PROVIDERS } from './catalog.js';

interface AgentOption {
  id: string;
  label: string;
  models: Array<{ id: string; label: string; provider: string; available: boolean }>;
}

@Controller('agents')
@UseGuards(PrincipalGuard)
export class AgentsController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** What a user may choose for a new chat. `available` says only whether the provider is configured. */
  @Get()
  list(): AgentOption[] {
    return Object.values(AGENTS).map((agent) => ({
      id: agent.id,
      label: agent.label,
      models: MODELS.filter((model) => model.agents.includes(agent.id)).map((model) => ({
        id: model.id,
        label: model.label,
        provider: PROVIDERS[model.provider].label,
        available: this.config.providers[model.provider].apiKey !== undefined,
      })),
    }));
  }
}
