import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { TurnEvents } from '../turns/turn-events.js';

export type DependencyState = 'up' | 'down';

export interface HealthReport {
  status: 'ok' | 'degraded';
  checks: Record<'postgres' | 'redis' | 'opensandbox', DependencyState>;
}

const CHECK_TIMEOUT_MS = 3000;
/** How long an answer is given again without asking the dependencies. */
const FRESH_MS = 5000;
/** A bad answer is kept for less, so that a recovery shows soon. */
const FRESH_DEGRADED_MS = 1000;

/**
 * Reports whether each infrastructure dependency answers. Never exposes connection details.
 *
 * The route is public, so what a caller can cause is bounded: one check runs at a time, whoever
 * asks meanwhile waits for that one, and its answer is given again for a few seconds. A check
 * opens no connection of its own: it uses the database pool and the Redis connection the
 * application already holds.
 */
@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);
  private running: Promise<HealthReport> | undefined;
  private last: { report: HealthReport; until: number } | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly database: Database,
    @Inject(TurnEvents) private readonly events: TurnEvents,
  ) {}

  check(): Promise<HealthReport> {
    if (this.last !== undefined && Date.now() < this.last.until) return Promise.resolve(this.last.report);
    this.running ??= this.measure()
      .then((report) => {
        this.last = { report, until: Date.now() + (report.status === 'ok' ? FRESH_MS : FRESH_DEGRADED_MS) };
        return report;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Asks every dependency once. Never rejects: a dependency that does not answer is `down`. */
  async measure(): Promise<HealthReport> {
    const [postgres, redis, opensandbox] = await Promise.all([
      this.probe('postgres', () => this.database.query('select 1')),
      this.probe('redis', () => this.events.ping()),
      this.probe('opensandbox', () => this.pingOpenSandbox()),
    ]);
    const checks = { postgres, redis, opensandbox };
    const status = Object.values(checks).every((state) => state === 'up') ? 'ok' : 'degraded';
    return { status, checks };
  }

  private async probe(name: string, ping: () => Promise<unknown>): Promise<DependencyState> {
    let timer: NodeJS.Timeout | undefined;
    try {
      // Neither the pool nor the shared Redis connection has a deadline of its own.
      await Promise.race([
        ping(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new DOMException('No answer in time.', 'TimeoutError'));
          }, CHECK_TIMEOUT_MS);
        }),
      ]);
      return 'up';
    } catch (error) {
      // Driver messages can contain connection strings, so only the error type is logged.
      this.logger.warn(`${name} health check failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  }

  private async pingOpenSandbox(): Promise<void> {
    const response = await fetch(`http://${this.config.openSandbox.domain}/health`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OpenSandbox health returned ${response.status}`);
  }
}
