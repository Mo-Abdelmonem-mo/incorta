import { createHmac, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConnectionConfig, Sandbox, SandboxApiException, SandboxManager } from '@alibaba-group/opensandbox';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import type { CredentialPolicy } from './credential-vault-mapping.js';
import { OpenSandboxSession } from './opensandbox-session.js';

/** Port the agent bridge listens on inside the sandbox. */
export const BRIDGE_PORT = 4319;
/** Port of the dev server the user sees as the live preview. */
export const PREVIEW_PORT = 8080;

const CREDENTIAL_GRACE_SECONDS = 30;

export interface SandboxAccess {
  /** Hosts the sandbox may reach. Everything else is denied. */
  allowedHosts: ReadonlyArray<string>;
  /** Set when the sandbox may use a provider credential, and only for these requests. */
  credentialPolicy?: CredentialPolicy;
  /** How long one stored credential may be used. Defaults to a turn's working time. */
  credentialLifetimeSeconds?: number;
}

/**
 * The mirror address for one sandbox. Every sandbox reaches the mirror from the same address,
 * so each is given its own signed path, and the mirror limits requests per path. The format is
 * the one `registry/proxy.mjs` checks.
 */
export function packageRegistryUrl(registry: { url: string; tokenSecret: string }): string {
  const clientId = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', registry.tokenSecret).update(clientId).digest('base64url');
  return `${registry.url}/c/${clientId}.${signature}/`;
}

/** Creates, reattaches and removes OpenSandbox sandboxes with the product's fixed limits. */
@Injectable()
export class OpenSandboxService {
  private readonly connection: ConnectionConfig;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.connection = new ConnectionConfig({
      domain: config.openSandbox.domain,
      apiKey: config.openSandbox.apiKey,
      // The first create on a machine waits for image pulls.
      requestTimeoutSeconds: 300,
    });
  }

  async create(access: SandboxAccess, abortSignal?: AbortSignal, metadata?: Record<string, string>): Promise<OpenSandboxSession> {
    const registry = this.config.sandbox.packageRegistry;
    const sandbox = await Sandbox.create({
      connectionConfig: this.connection,
      image: this.config.sandbox.image,
      resource: this.config.sandbox.resource,
      timeoutSeconds: this.config.sandbox.timeoutSeconds,
      readyTimeoutSeconds: 120,
      networkPolicy: {
        defaultAction: 'deny',
        egress: [
          ...access.allowedHosts.map((target) => ({ action: 'allow' as const, target })),
          // One port on one address: the package mirror, and no other service on that host.
          ...(registry === undefined ? [] : [{ action: 'allow' as const, target: registry.address, ports: [registry.port] }]),
        ],
      },
      env: {
        // The sandbox's start script waits 15 s before trusting a sidecar certificate that was
        // already there, in case it is left over from an earlier sidecar. A new sandbox gets a
        // new, empty volume, so there is nothing left over; a wrong certificate would only make
        // TLS fail, and the script keeps watching for a replacement.
        MITM_CA_STABILIZE_WINDOW: '0',
        ...(registry === undefined
          ? {}
          : {
              npm_config_registry: packageRegistryUrl(registry),
              // The mirror is read-only: these would only produce refused requests.
              npm_config_audit: 'false',
              npm_config_fund: 'false',
              npm_config_update_notifier: 'false',
            }),
      },
      // Real credentials are injected by the egress sidecar, outside the workload.
      credentialProxy: { enabled: true },
      ...(metadata === undefined ? {} : { metadata }),
      ...(abortSignal === undefined ? {} : { signal: abortSignal }),
    });
    return this.toSession(sandbox, access);
  }

  /**
   * Reattaches to an existing sandbox, waking it if it was paused. Never creates one.
   *
   * The server deletes a sandbox when its time runs out, whether or not it is in use, so every
   * reattachment restarts the clock: a sandbox lives for the configured time after the last
   * turn that used it began.
   */
  async resume(sandboxId: string, access: SandboxAccess, readyTimeoutSeconds = 60): Promise<OpenSandboxSession> {
    const options = { connectionConfig: this.connection, sandboxId };
    // A paused sandbox cannot answer a health check, so look at its state before waiting on it.
    let sandbox = await Sandbox.connect({ ...options, skipHealthCheck: true });
    try {
      const { status } = await sandbox.getInfo();
      if (status.state === 'Paused') {
        await sandbox.close();
        sandbox = await Sandbox.resume(options);
      } else {
        await sandbox.waitUntilReady({ readyTimeoutSeconds, pollingIntervalMillis: 200 });
      }
      await sandbox.renew(this.config.sandbox.timeoutSeconds);
    } catch (error) {
      await sandbox.close();
      throw error;
    }
    return this.toSession(sandbox, access);
  }

  /**
   * Reattaches to a running sandbox for reading only: no network access is granted and no
   * credential can be brokered through the returned session.
   */
  async attach(sandboxId: string): Promise<OpenSandboxSession> {
    const handle = await Sandbox.connect({ connectionConfig: this.connection, sandboxId, skipHealthCheck: true });
    return this.toSession(handle, { allowedHosts: [] });
  }

  /** The state of a sandbox and where its preview port is published. Undefined when it no longer exists. */
  async inspect(sandboxId: string): Promise<{ state: string; previewUrl: string; expiresAt: Date | null; createdAt: Date } | undefined> {
    let handle: Sandbox;
    try {
      handle = await Sandbox.connect({ connectionConfig: this.connection, sandboxId, skipHealthCheck: true });
    } catch (error) {
      if (error instanceof SandboxApiException && error.statusCode === 404) return undefined;
      throw error;
    }
    try {
      const [info, endpoint] = await Promise.all([handle.getInfo(), handle.getEndpoint(PREVIEW_PORT)]);
      return { state: info.status.state, previewUrl: `http://${endpoint.endpoint}/`, expiresAt: info.expiresAt, createdAt: info.createdAt };
    } catch (error) {
      if (error instanceof SandboxApiException && error.statusCode === 404) return undefined;
      throw error;
    } finally {
      await handle.close();
    }
  }

  /** What a sandbox is using right now. Undefined when it is gone or cannot say. */
  async usage(sandboxId: string): Promise<{ cpuPercent: number; memoryUsedMiB: number; memoryTotalMiB: number } | undefined> {
    let handle: Sandbox | undefined;
    try {
      handle = await Sandbox.connect({ connectionConfig: this.connection, sandboxId, skipHealthCheck: true });
      const metrics = await handle.getMetrics();
      return { cpuPercent: metrics.cpuUsedPercentage, memoryUsedMiB: metrics.memoryUsedMiB, memoryTotalMiB: metrics.memoryTotalMiB };
    } catch {
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /** The sandboxes on the server that carry this metadata, whatever their state, and when each was created. */
  async listByMetadata(metadata: Record<string, string>): Promise<Array<{ id: string; createdAt: Date }>> {
    const manager = SandboxManager.create({ connectionConfig: this.connection });
    try {
      const found: Array<{ id: string; createdAt: Date }> = [];
      for (let page = 1; page <= 20; page += 1) {
        const { items } = await manager.listSandboxInfos({ metadata, page, pageSize: 100 });
        found.push(...items.map((item) => ({ id: item.id, createdAt: item.createdAt })));
        if (items.length < 100) break;
      }
      return found;
    } finally {
      await manager.close();
    }
  }

  /** Deletes a sandbox by id, for when no session handle is held. A missing sandbox is not an error. */
  async destroy(sandboxId: string): Promise<void> {
    const handle = await Sandbox.connect({
      connectionConfig: this.connection,
      sandboxId,
      skipHealthCheck: true,
    }).catch((error: unknown) => {
      if (error instanceof SandboxApiException && error.statusCode === 404) return undefined;
      throw error;
    });
    if (handle !== undefined) await this.toSession(handle, { allowedHosts: [] }).destroy();
  }

  private toSession(sandbox: Sandbox, access: SandboxAccess): OpenSandboxSession {
    return new OpenSandboxSession({
      sandbox,
      ports: [BRIDGE_PORT, PREVIEW_PORT],
      // A turn's working time, and a little more for the last request to leave.
      credentialLifetimeSeconds: access.credentialLifetimeSeconds ?? this.config.turns.maxSeconds + CREDENTIAL_GRACE_SECONDS,
      ...(access.credentialPolicy === undefined ? {} : { credentialPolicy: access.credentialPolicy }),
    });
  }
}
