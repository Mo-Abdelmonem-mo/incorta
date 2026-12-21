import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { UIMessageChunk } from 'ai';
import { createClient } from 'redis';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

/** How long a finished turn's stream stays available for a late reconnect. */
const RETAIN_SECONDS = 60 * 60;
/** A log that is never closed, because Redis was unreachable at the end, still expires. */
const ABANDONED_SECONDS = 24 * 60 * 60;
const BLOCK_MS = 2000;

/** What XREAD returns for one stream: the client library types it loosely. */
type StreamReply = Array<{ messages: Array<{ id: string; message: Record<string, string> }> }> | null;

/**
 * The ordered event log of each turn, kept in a Redis stream.
 *
 * The turn writes to it; any number of browser connections read it from the beginning, so a
 * refresh or a second tab replays what was missed and then follows live. PostgreSQL stays
 * the record of what was said: this log only carries delivery.
 */
@Injectable()
export class TurnEvents implements OnModuleInit, OnApplicationShutdown {
  private readonly client;
  private readonly prefix: string;
  private connecting: Promise<unknown> = Promise.resolve();

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.prefix = config.redisKeyPrefix;
    this.client = createClient({
      url: config.redisUrl,
      // While Redis is unreachable a write must fail at once, not queue up behind a reconnect.
      disableOfflineQueue: true,
      socket: { connectTimeout: 3000, reconnectStrategy: (retries) => Math.min(retries * 200, 2000) },
    });
    this.client.on('error', () => undefined);
  }

  onModuleInit(): void {
    // Keeps retrying in the background; the API must start even when Redis is down.
    this.connecting = this.client.connect().catch(() => undefined);
  }

  /** Waits, for a bounded time, until the first connection attempt has finished. */
  async whenReady(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([this.connecting, timeout]);
    clearTimeout(timer);
  }

  /** Runs after every `onModuleDestroy`, so turns that are stopping can still close their logs. */
  onApplicationShutdown(): void {
    this.client.destroy();
  }

  /** Asks Redis for a sign of life on the connection that is already open. Fails at once while it is down. */
  async ping(): Promise<void> {
    await this.client.ping();
  }

  private key(turnId: string): string {
    return `${this.prefix}turn:${turnId}:events`;
  }

  /** Creates the log. Called before any agent work so that a turn never runs undeliverable. */
  async open(turnId: string): Promise<void> {
    await this.client.xAdd(this.key(turnId), '*', { open: '1' });
    await this.client.expire(this.key(turnId), ABANDONED_SECONDS);
  }

  async append(turnId: string, chunk: UIMessageChunk): Promise<void> {
    await this.client.xAdd(this.key(turnId), '*', { chunk: JSON.stringify(chunk) });
  }

  /** Marks the log complete. Readers stop here. */
  async end(turnId: string): Promise<void> {
    await this.client.xAdd(this.key(turnId), '*', { end: '1' });
    await this.client.expire(this.key(turnId), RETAIN_SECONDS);
  }

  /**
   * Yields every event from the start of the turn, then follows it until it ends. `isLive` says
   * whether anything can still write to the log: a log whose turn is gone, and that was never
   * closed, must not keep a reader waiting.
   */
  async *read(turnId: string, abortSignal: AbortSignal, isLive: () => boolean): AsyncGenerator<UIMessageChunk> {
    const key = this.key(turnId);
    const reader = this.client.duplicate();
    reader.on('error', () => undefined);
    await reader.connect();
    try {
      let lastId = '0';
      while (!abortSignal.aborted) {
        const reply = (await reader.xRead({ key, id: lastId }, { BLOCK: BLOCK_MS, COUNT: 200 })) as StreamReply;
        const messages = reply?.[0]?.messages ?? [];
        // Nothing new and nobody who could still write: the log is finished, expired or was never made.
        if (messages.length === 0 && !isLive()) return;
        for (const { id, message } of messages) {
          lastId = id;
          if (message['end'] !== undefined) return;
          const chunk = message['chunk'];
          if (chunk !== undefined) yield JSON.parse(chunk) as UIMessageChunk;
        }
      }
    } finally {
      reader.destroy();
    }
  }
}
