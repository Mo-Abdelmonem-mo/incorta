import { Inject, Injectable, Logger } from '@nestjs/common';
import { Client } from 'pg';
import { createClient } from 'redis';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

export type DependencyState = 'up' | 'down';

export interface HealthReport {
  status: 'ok' | 'degraded';
  checks: Record<'postgres' | 'redis' | 'opensandbox', DependencyState>;
}

const CHECK_TIMEOUT_MS = 3000;

/** Reports whether each infrastructure dependency answers. Never exposes connection details. */
@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async check(): Promise<HealthReport> {
    const [postgres, redis, opensandbox] = await Promise.all([
      this.probe('postgres', () => this.pingPostgres()),
      this.probe('redis', () => this.pingRedis()),
      this.probe('opensandbox', () => this.pingOpenSandbox()),
    ]);
    const checks = { postgres, redis, opensandbox };
    const status = Object.values(checks).every((state) => state === 'up') ? 'ok' : 'degraded';
    return { status, checks };
  }

  private async probe(name: string, ping: () => Promise<void>): Promise<DependencyState> {
    try {
      await ping();
      return 'up';
    } catch (error) {
      // Driver messages can contain connection strings, so only the error type is logged.
      this.logger.warn(`${name} health check failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return 'down';
    }
  }

  private async pingPostgres(): Promise<void> {
    const client = new Client({
      connectionString: this.config.databaseUrl,
      connectionTimeoutMillis: CHECK_TIMEOUT_MS,
      query_timeout: CHECK_TIMEOUT_MS,
    });
    // A connection that drops after connecting emits 'error'; unhandled, that would crash the process.
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.query('select 1');
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async pingRedis(): Promise<void> {
    const client = createClient({
      url: this.config.redisUrl,
      socket: { connectTimeout: CHECK_TIMEOUT_MS, reconnectStrategy: false },
    });
    // Connection failures surface through connect(); without a listener they would also crash the process.
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.ping();
    } finally {
      client.destroy();
    }
  }

  private async pingOpenSandbox(): Promise<void> {
    const response = await fetch(`http://${this.config.openSandbox.domain}/health`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OpenSandbox health returned ${response.status}`);
  }
}
