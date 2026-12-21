import { Module } from '@nestjs/common';
import { AdminController } from './admin/admin.controller.js';
import { RoutingController } from './admin/routing.controller.js';
import { SandboxesController } from './admin/sandboxes.controller.js';
import { UsersController } from './admin/users.controller.js';
import { UsersService } from './admin/users.service.js';
import { AdminService } from './admin/admin.service.js';
import { AgentsController } from './agents/agents.controller.js';
import { AdminGuard, PrincipalGuard, Sessions } from './auth/principal.js';
import { SessionController } from './auth/session.controller.js';
import { ChatsController } from './chats/chats.controller.js';
import { ChatsService } from './chats/chats.service.js';
import { RateLimiter } from './common/rate-limiter.js';
import { APP_CONFIG, loadAppConfig } from './config/app-config.js';
import { Database } from './database/database.js';
import { HealthController } from './health/health.controller.js';
import { HealthService } from './health/health.service.js';
import { PreviewController } from './preview/preview.controller.js';
import { PreviewGateway } from './preview/preview-gateway.js';
import { PreviewTargets } from './preview/preview-targets.js';
import { ProviderRegistry } from './providers/provider-registry.js';
import { ProvidersController } from './providers/providers.controller.js';
import { ProvidersService } from './providers/providers.service.js';
import { OpenSandboxService } from './sandbox/opensandbox.service.js';
import { SandboxLifecycle } from './sandbox/sandbox-lifecycle.js';
import { SandboxPool } from './sandbox/sandbox-pool.js';
import { SnapshotStore } from './sandbox/snapshot-store.js';
import { SettingsService } from './settings/settings.service.js';
import { SkillsController } from './skills/skills.controller.js';
import { SkillsService } from './skills/skills.service.js';
import { AGENT_RUNNER } from './turns/agent-runner.js';
import { Availability } from './turns/availability.js';
import { HarnessAgentRunner } from './turns/harness-agent-runner.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations } from './turns/provider-destination.js';
import { TurnEvents } from './turns/turn-events.js';
import { TurnsController } from './turns/turns.controller.js';
import { TurnsService } from './turns/turns.service.js';
import { AttachmentsService } from './workspace/attachments.service.js';
import { WorkspaceController } from './workspace/workspace.controller.js';
import { WorkspaceService } from './workspace/workspace.service.js';

// Dependencies are injected by explicit token (`@Inject`) throughout, so the code does not
// rely on emitted decorator metadata and behaves the same under tsc, tsx and Vitest.
@Module({
  controllers: [HealthController, SessionController, AgentsController, ChatsController, TurnsController, WorkspaceController, PreviewController, AdminController, UsersController, RoutingController, SkillsController, ProvidersController, SandboxesController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadAppConfig() },
    Database,
    HealthService,
    OpenSandboxService,
    SandboxPool,
    SnapshotStore,
    SandboxLifecycle,
    RateLimiter,
    Sessions,
    PrincipalGuard,
    AdminGuard,
    SettingsService,
    AdminService,
    UsersService,
    SkillsService,
    ProviderRegistry,
    ProvidersService,
    Availability,
    ChatsService,
    TurnEvents,
    TurnsService,
    WorkspaceService,
    PreviewTargets,
    PreviewGateway,
    AttachmentsService,
    // The application always talks to the providers themselves. Only tests name stand-ins.
    { provide: PROVIDER_DESTINATIONS, useValue: { mode: 'live' } satisfies ProviderDestinations },
    HarnessAgentRunner,
    { provide: AGENT_RUNNER, useExisting: HarnessAgentRunner },
  ],
})
export class AppModule {}
