import { posix } from 'node:path';
import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1PortEndpoint,
  HarnessV1RequestTransformation,
} from '@ai-sdk/harness';
import type {
  Experimental_SandboxProcess as SandboxProcess,
  Experimental_SandboxSession as SandboxSession,
  Experimental_WritableSandboxProcess as WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import { SandboxApiException, type Sandbox, type SandboxFiles } from '@alibaba-group/opensandbox';
import { type CredentialPolicy, toCredentialVaultRequest } from './credential-vault-mapping.js';
import { spawnSandboxProcess } from './sandbox-process.js';

/** The unprivileged account every agent command and file operation runs as. */
export const SANDBOX_USER = { uid: 1000, gid: 1000, home: '/home/node' } as const;

/** The only directory the product treats as the chat's workspace. */
export const WORKSPACE_ROOT = '/workspace';

type RunOptions = Parameters<SandboxSession['run']>[0];
type SpawnOptions = Parameters<SandboxSession['spawn']>[0];

export interface OpenSandboxSessionOptions {
  sandbox: Sandbox;
  /** Ports exposed to the API process. The first one is used by the agent bridge. */
  ports: ReadonlyArray<number>;
  /** The only requests a provider credential may be attached to. Without it, brokering is refused. */
  credentialPolicy?: CredentialPolicy;
  /** How long the sidecar may use one stored credential before it refuses on its own. */
  credentialLifetimeSeconds: number;
  /** What the sandbox's command service demands on every call. Absent for a sandbox created before it demanded anything. */
  accessHeaders?: Readonly<Record<string, string>>;
}

function isNotFound(error: unknown): boolean {
  return error instanceof SandboxApiException && error.statusCode === 404;
}

/**
 * The harness sandbox interface implemented on an OpenSandbox sandbox.
 *
 * `setNetworkPolicy` and `setRequestTransformations` are intentionally absent: the egress
 * policy is decided by the API when the sandbox is created and nothing an agent or a
 * harness adapter does at runtime can replace it.
 */
export class OpenSandboxSession implements HarnessV1NetworkSandboxSession {
  readonly defaultWorkingDirectory = WORKSPACE_ROOT;
  readonly ports: ReadonlyArray<number>;
  readonly description: string;

  private readonly sandbox: Sandbox;
  private readonly files: SandboxFiles;
  private readonly credentialPolicy: CredentialPolicy | undefined;
  private readonly credentialLifetimeSeconds: number;
  private readonly accessHeaders: Readonly<Record<string, string>>;
  private destroying: Promise<void> | undefined;

  constructor(options: OpenSandboxSessionOptions) {
    this.sandbox = options.sandbox;
    this.ports = options.ports;
    this.credentialPolicy = options.credentialPolicy;
    this.credentialLifetimeSeconds = options.credentialLifetimeSeconds;
    this.accessHeaders = options.accessHeaders ?? {};
    if (options.sandbox.files.withIdentity === undefined) {
      // Without it file operations would run as root. Refuse rather than widen privileges.
      throw new Error('This OpenSandbox runtime cannot perform file operations as the sandbox user.');
    }
    this.files = options.sandbox.files.withIdentity(SANDBOX_USER.uid, SANDBOX_USER.gid);
    this.description =
      `Isolated Linux container. Work inside ${WORKSPACE_ROOT}. ` +
      'A web server listening on port 8080 is shown to the user as the live preview. ' +
      'Outbound network access is denied by default.';
  }

  get id(): string {
    return this.sandbox.id;
  }

  // --- Files -------------------------------------------------------------------------

  readBinaryFile: SandboxSession['readBinaryFile'] = async ({ path }) => {
    try {
      return await this.files.readBytes(this.resolve(path));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  readFile: SandboxSession['readFile'] = async (options) => {
    const bytes = await this.readBinaryFile(options);
    if (bytes === null) return null;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  };

  readTextFile: SandboxSession['readTextFile'] = async ({ encoding, startLine, endLine, ...rest }) => {
    const bytes = await this.readBinaryFile(rest);
    if (bytes === null) return null;
    const text = new TextDecoder(encoding ?? 'utf-8').decode(bytes);
    if (startLine === undefined && endLine === undefined) return text;
    return text
      .split('\n')
      .slice(Math.max((startLine ?? 1) - 1, 0), endLine)
      .join('\n');
  };

  writeFile: SandboxSession['writeFile'] = async ({ path, content }) => {
    await this.files.writeFiles([{ path: this.resolve(path), data: content }]);
  };

  writeBinaryFile: SandboxSession['writeBinaryFile'] = async ({ path, content }) => {
    await this.files.writeFiles([{ path: this.resolve(path), data: content }]);
  };

  writeTextFile: SandboxSession['writeTextFile'] = async ({ path, content, encoding }) => {
    const data =
      encoding === undefined || /^utf-?8$/i.test(encoding)
        ? content
        : new Uint8Array(Buffer.from(content, encoding as BufferEncoding));
    await this.files.writeFiles([{ path: this.resolve(path), data }]);
  };

  stat: SandboxSession['stat'] = async ({ path }) => {
    const resolved = this.resolve(path);
    try {
      const info = (await this.files.getFileInfo([resolved]))[resolved];
      if (info === undefined) return null;
      const type = info.type === 'file' || info.type === 'directory' ? info.type : 'other';
      return { type, size: info.size ?? 0 };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  listDirectory: SandboxSession['listDirectory'] = async ({ path }) => {
    try {
      const entries = await this.files.listDirectory({ path: this.resolve(path), depth: 1 });
      return entries.map((entry) => ({
        name: posix.basename(entry.path),
        type:
          entry.type === 'file' || entry.type === 'directory' || entry.type === 'symlink'
            ? entry.type
            : 'other',
      }));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  deleteFile: SandboxSession['deleteFile'] = async ({ path }) => {
    const info = await this.stat({ path });
    if (info === null) return false;
    if (info.type === 'directory') {
      throw new Error(`Cannot delete ${path}: it is a directory.`);
    }
    await this.files.deleteFiles([this.resolve(path)]);
    return true;
  };

  // --- Processes ---------------------------------------------------------------------

  // The overloads distinguish writable stdin, which this runtime cannot provide.
  spawn = ((options: SpawnOptions): Promise<SandboxProcess | WritableSandboxProcess> => {
    if (options.stdin === true) {
      return Promise.reject(
        new Error('OpenSandbox command execution does not provide a writable stdin.'),
      );
    }
    return spawnSandboxProcess({
      commands: this.sandbox.commands,
      command: options.command,
      runOptions: {
        workingDirectory: this.resolve(options.workingDirectory ?? '.'),
        uid: SANDBOX_USER.uid,
        gid: SANDBOX_USER.gid,
        envs: { HOME: SANDBOX_USER.home, ...options.env },
      },
      abortSignal: options.abortSignal,
    });
  }) as SandboxSession['spawn'];

  run: SandboxSession['run'] = async ({ maxOutputLength, ...options }: RunOptions) => {
    const process = await this.spawn(options);
    const [stdout, stderr, { exitCode }] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.wait(),
    ]);
    if (maxOutputLength === undefined) return { exitCode, stdout, stderr };
    return {
      exitCode,
      stdout: stdout.slice(0, maxOutputLength),
      stderr: stderr.slice(0, maxOutputLength),
      stdoutLength: stdout.length,
      stderrLength: stderr.length,
    };
  };

  // --- Network and lifecycle ---------------------------------------------------------

  getPortEndpoint: HarnessV1NetworkSandboxSession['getPortEndpoint'] = async ({ port, protocol }) => {
    if (!this.ports.includes(port)) {
      throw new Error(`Port ${port} is not exposed by this sandbox.`);
    }
    const endpoint = await this.sandbox.getEndpoint(port);
    // A port with a path is reached through the sandbox's command service, which asks for the
    // access token and passes it on to whatever listens on that port. The preview port is
    // published on its own and leads to whatever the workspace runs there, so it is never sent
    // the token. Its address is of use only to a caller that can answer the guard in front of it
    // (`OpenSandboxService.previewConnect`).
    const headers = { ...endpoint.headers, ...(endpoint.endpoint.includes('/') ? this.accessHeaders : {}) };
    const result: HarnessV1PortEndpoint = {
      url: `${protocol ?? 'http'}://${endpoint.endpoint}`,
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
    };
    return result;
  };

  /**
   * Stores the provider credential in the egress sidecar, replacing any earlier one.
   * The harness adapter calls this each time it starts a session.
   */
  addRequestTransformations = async (
    transformations: ReadonlyArray<HarnessV1RequestTransformation>,
  ): Promise<void> => {
    // Built anew each time it is stored, so each stay in the sidecar is its own lease.
    const store = async (): Promise<void> => {
      const request = toCredentialVaultRequest(transformations, this.credentialPolicy, this.credentialLifetimeSeconds);
      await this.revokeCredentials();
      await this.sandbox.credentialVault.create(request);
    };
    await store();
    this.restoreCredentials = store;
  };

  /**
   * Puts back the credential that `revokeCredentials` removed, for a turn that had none stored
   * while it waited for the user. Does nothing when this session never stored one.
   */
  restoreCredentials: () => Promise<void> = () => Promise.resolve();

  /** Removes the provider credential from the egress sidecar. Safe when none is stored. */
  revokeCredentials = async (): Promise<void> => {
    try {
      await this.sandbox.credentialVault.delete();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  };

  /** Pauses the container. Its filesystem and identity are kept for a later resume. */
  stop = async (): Promise<void> => {
    const info = await this.sandbox.getInfo();
    if (info.status.state === 'Running') await this.sandbox.pause();
  };

  /** Releases this handle's connections. The container keeps running. */
  close = (): Promise<void> => this.sandbox.close();

  /** Deletes the container. Repeated and concurrent calls share one delete; a failed one can be retried. */
  destroy = (): Promise<void> => {
    this.destroying ??= this.deleteSandbox().catch((error: unknown) => {
      this.destroying = undefined;
      throw error;
    });
    return this.destroying;
  };

  private async deleteSandbox(): Promise<void> {
    try {
      await this.sandbox.kill();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    await this.sandbox.close();
  }

  restricted = (): SandboxSession => ({
    description: this.description,
    readFile: this.readFile,
    readBinaryFile: this.readBinaryFile,
    readTextFile: this.readTextFile,
    writeFile: this.writeFile,
    writeBinaryFile: this.writeBinaryFile,
    writeTextFile: this.writeTextFile,
    stat: this.stat,
    listDirectory: this.listDirectory,
    deleteFile: this.deleteFile,
    spawn: this.spawn,
    run: this.run,
  });

  private resolve(path: string): string {
    return posix.isAbsolute(path) ? posix.normalize(path) : posix.join(WORKSPACE_ROOT, path);
  }
}
