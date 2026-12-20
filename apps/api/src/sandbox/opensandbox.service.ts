import { Inject, Injectable } from '@nestjs/common';
import { ConnectionConfig, Sandbox, SandboxApiException } from '@alibaba-group/opensandbox';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import type { CredentialPolicy } from './credential-vault-mapping.js';
import { OpenSandboxSession } from './opensandbox-session.js';

/** Port the agent bridge listens on inside the sandbox. */
export const BRIDGE_PORT = 4319;
/** Port of the dev server the user sees as the live preview. */
export const PREVIEW_PORT = 8080;

export interface SandboxAccess {
  /** Hosts the sandbox may reach. Everything else is denied. */
  allowedHosts: ReadonlyArray<string>;
  /** Set when the sandbox may use a provider credential, and only for these requests. */
  credentialPolicy?: CredentialPolicy;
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

  async create(access: SandboxAccess, abortSignal?: AbortSignal): Promise<OpenSandboxSession> {
    const sandbox = await Sandbox.create({
      connectionConfig: this.connection,
      image: this.config.sandbox.image,
      resource: this.config.sandbox.resource,
      timeoutSeconds: this.config.sandbox.timeoutSeconds,
      readyTimeoutSeconds: 120,
      networkPolicy: {
        defaultAction: 'deny',
        egress: access.allowedHosts.map((target) => ({ action: 'allow' as const, target })),
      },
      // Real credentials are injected by the egress sidecar, outside the workload.
      credentialProxy: { enabled: true },
      ...(abortSignal === undefined ? {} : { signal: abortSignal }),
    });
    return this.toSession(sandbox, access);
  }

  /** Reattaches to an existing sandbox, waking it if it was paused. Never creates one. */
  async resume(sandboxId: string, access: SandboxAccess): Promise<OpenSandboxSession> {
    const options = { connectionConfig: this.connection, sandboxId };
    // A paused sandbox cannot answer a health check, so look at its state before waiting on it.
    const handle = await Sandbox.connect({ ...options, skipHealthCheck: true });
    try {
      const { status } = await handle.getInfo();
      if (status.state !== 'Paused') {
        await handle.waitUntilReady({ readyTimeoutSeconds: 60, pollingIntervalMillis: 200 });
        return this.toSession(handle, access);
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    return this.toSession(await Sandbox.resume(options), access);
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
      ...(access.credentialPolicy === undefined ? {} : { credentialPolicy: access.credentialPolicy }),
    });
  }
}
