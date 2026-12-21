import { createHash, createHmac, randomBytes } from 'node:crypto';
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

/**
 * Metadata key that holds the nonce a sandbox's access token is derived from. The nonce is not
 * a secret; a sandbox without it was created before tokens existed and accepts calls without one.
 */
export const ACCESS_NONCE_KEY = 'incorta-access';
/** The header the command service inside a sandbox (execd) checks on every call. */
export const ACCESS_HEADER = 'X-EXECD-ACCESS-TOKEN';
const ACCESS_KEY_LABEL = 'incorta/sandbox-access/v1';
const ACCESS_NONCE = /^[0-9a-f]{32}$/;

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
  /** For calls to the sandbox server only. Calls into a sandbox use `connectionFor`. */
  private readonly connection: ConnectionConfig;
  /** Derived from the sandbox server's key, so that key is never itself used to sign anything. */
  private readonly accessKey: Buffer;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.connection = this.connectionFor(undefined);
    this.accessKey = createHmac('sha256', config.openSandbox.apiKey).update(ACCESS_KEY_LABEL).digest();
  }

  /**
   * The token one sandbox's command service demands. Any local process can reach that service's
   * published port, and the sandbox server forwards to it without asking for its own key, so
   * without the token either could run commands in any sandbox.
   *
   * It is never stored: it is recomputed from the nonce in the sandbox's metadata and a key only
   * this process can derive. The sandbox itself is given a SHA-256 of it to compare against.
   */
  private accessToken(nonce: string): string {
    return createHmac('sha256', this.accessKey).update(nonce).digest('base64url');
  }

  private connectionFor(nonce: string | undefined): ConnectionConfig {
    return new ConnectionConfig({
      domain: this.config.openSandbox.domain,
      apiKey: this.config.openSandbox.apiKey,
      // The first create on a machine waits for image pulls.
      requestTimeoutSeconds: 300,
      ...(nonce === undefined ? {} : { headers: { [ACCESS_HEADER]: this.accessToken(nonce) } }),
    });
  }

  /** The nonce a sandbox was created with. Undefined for one created before access tokens. */
  private async accessNonce(sandboxId: string): Promise<string | undefined> {
    const manager = SandboxManager.create({ connectionConfig: this.connection });
    try {
      const nonce = (await manager.getSandboxInfo(sandboxId)).metadata?.[ACCESS_NONCE_KEY];
      if (nonce !== undefined && !ACCESS_NONCE.test(nonce)) throw new Error('The sandbox carries an access nonce this API did not write.');
      return nonce;
    } finally {
      await manager.close();
    }
  }

  /**
   * A handle whose calls into the sandbox carry its access token. It is not checked for health,
   * and the caller closes it. Fails as the sandbox server does when the sandbox is gone.
   */
  async connect(sandboxId: string): Promise<Sandbox> {
    return (await this.open(sandboxId)).sandbox;
  }

  private async open(sandboxId: string): Promise<{ sandbox: Sandbox; connection: ConnectionConfig }> {
    const connection = this.connectionFor(await this.accessNonce(sandboxId));
    return { sandbox: await Sandbox.connect({ connectionConfig: connection, sandboxId, skipHealthCheck: true }), connection };
  }

  async create(access: SandboxAccess, abortSignal?: AbortSignal, metadata?: Record<string, string>): Promise<OpenSandboxSession> {
    const registry = this.config.sandbox.packageRegistry;
    const nonce = randomBytes(16).toString('hex');
    const connection = this.connectionFor(nonce);
    const verifier = createHash('sha256').update(this.accessToken(nonce)).digest('hex');
    const sandbox = await Sandbox.create({
      connectionConfig: connection,
      image: this.config.sandbox.image,
      resource: this.config.sandbox.resource,
      timeoutSeconds: this.config.sandbox.timeoutSeconds,
      readyTimeoutSeconds: 120,
      networkPolicy: {
        defaultAction: 'deny',
        egress: [
          // The pinned server takes no port list for a host name ("ports are not supported for
          // domain targets yet"), so the limit to the proxied ports is set in the sidecar image.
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
        // Only a hash of the token: what runs in the sandbox can read this, and cannot turn it
        // back into the token. The format is execd's own, "sha256:<key id>:<nonce>:<hash>".
        EXECD_ACCESS_TOKEN: `sha256:v1:${nonce}:${verifier}`,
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
      metadata: { ...metadata, [ACCESS_NONCE_KEY]: nonce },
      ...(abortSignal === undefined ? {} : { signal: abortSignal }),
    });
    return this.toSession(sandbox, access, connection);
  }

  /**
   * Reattaches to an existing sandbox, waking it if it was paused. Never creates one.
   *
   * The server deletes a sandbox when its time runs out, whether or not it is in use, so every
   * reattachment restarts the clock: a sandbox lives for the configured time after the last
   * turn that used it began.
   */
  async resume(sandboxId: string, access: SandboxAccess, readyTimeoutSeconds = 60): Promise<OpenSandboxSession> {
    const connection = this.connectionFor(await this.accessNonce(sandboxId));
    const options = { connectionConfig: connection, sandboxId };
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
    return this.toSession(sandbox, access, connection);
  }

  /**
   * Reattaches to a running sandbox for reading only: no network access is granted and no
   * credential can be brokered through the returned session.
   */
  async attach(sandboxId: string): Promise<OpenSandboxSession> {
    const { sandbox, connection } = await this.open(sandboxId);
    return this.toSession(sandbox, { allowedHosts: [] }, connection);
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
      handle = await this.connect(sandboxId);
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
    // Deleting is a call to the sandbox server, not into the sandbox: no token is involved.
    if (handle !== undefined) await this.toSession(handle, { allowedHosts: [] }, this.connection).destroy();
  }

  private toSession(sandbox: Sandbox, access: SandboxAccess, connection: ConnectionConfig): OpenSandboxSession {
    const token = connection.headers[ACCESS_HEADER];
    return new OpenSandboxSession({
      sandbox,
      ...(token === undefined ? {} : { accessHeaders: { [ACCESS_HEADER]: token } }),
      ports: [BRIDGE_PORT, PREVIEW_PORT],
      // A turn's working time, and a little more for the last request to leave.
      credentialLifetimeSeconds: access.credentialLifetimeSeconds ?? this.config.turns.maxSeconds + CREDENTIAL_GRACE_SECONDS,
      ...(access.credentialPolicy === undefined ? {} : { credentialPolicy: access.credentialPolicy }),
    });
  }
}
