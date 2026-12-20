import { Module } from '@nestjs/common';
import { APP_CONFIG, loadAppConfig } from './config/app-config.js';
import { HealthController } from './health/health.controller.js';
import { HealthService } from './health/health.service.js';
import { OpenSandboxService } from './sandbox/opensandbox.service.js';

// Dependencies are injected by explicit token (`@Inject`) throughout, so the code does not
// rely on emitted decorator metadata and behaves the same under tsc, tsx and Vitest.
@Module({
  controllers: [HealthController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadAppConfig() },
    HealthService,
    OpenSandboxService,
  ],
})
export class AppModule {}
