import { Inject, Injectable } from '@nestjs/common';
import { OpenSandboxService } from '../sandbox/opensandbox.service.js';

/**
 * Where a sandbox's preview port is published. The one question the gateway asks the sandbox
 * server, kept apart so tests without a sandbox can answer it with a local server.
 */
@Injectable()
export class PreviewTargets {
  constructor(@Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService) {}

  /** `host:port` of the published preview port, or undefined when the sandbox is gone or not running. */
  async endpoint(sandboxId: string): Promise<string | undefined> {
    const view = await this.sandboxes.inspect(sandboxId);
    if (view?.state !== 'Running') return undefined;
    return new URL(view.previewUrl).host;
  }
}

/**
 * Splits a published endpoint and refuses any that is not a port on the one address sandbox
 * ports are published on. The gateway connects nowhere else, whatever the sandbox server says.
 */
export function checkedEndpoint(endpoint: string, publishHost: string): { host: string; port: number } | undefined {
  const match = /^([0-9.]+):(\d{1,5})$/.exec(endpoint);
  if (match === null) return undefined;
  const port = Number(match[2]);
  if (match[1] !== publishHost || port < 1 || port > 65535) return undefined;
  return { host: publishHost, port };
}
