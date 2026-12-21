import { posix } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Principal } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import { WORKSPACE_ROOT, type OpenSandboxSession } from '../sandbox/opensandbox-session.js';
import { OpenSandboxService } from '../sandbox/opensandbox.service.js';
import { type LifecycleStatus, SandboxLifecycle } from '../sandbox/sandbox-lifecycle.js';

export type SandboxStatus = 'none' | 'starting' | 'ready' | 'error';

export interface SandboxView {
  status: SandboxStatus;
  /**
   * Whether something in the sandbox is answering on the preview port right now. Where the
   * port is published is not part of this answer: the browser reaches a preview only through
   * the preview gateway, at an address it asks for separately.
   */
  previewLive: boolean;
  /** Whether the chat's files are in a running sandbox, being saved, or saved with the sandbox stopped. */
  lifecycle: LifecycleStatus;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
}

export interface WorkspaceListing {
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  kind: 'text' | 'image' | 'binary';
  mediaType: string | null;
  content: string | null;
  truncated: boolean;
}

const MAX_ENTRIES = 500;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PATH_CHARS = 1024;

/** Exit codes of the scripts below. */
const NOT_FOUND = 3;
const OUTSIDE_WORKSPACE = 4;
const WRONG_TYPE = 5;

/**
 * Resolves `$P` to a real path inside the sandbox and refuses anything that is not under the
 * workspace, so a symbolic link cannot lead a request out of it. The path arrives in the
 * environment and is never part of the command text.
 */
const RESOLVE = `real=$(realpath -e -- "$P" 2>/dev/null) || exit ${NOT_FOUND}
case "$real/" in ${WORKSPACE_ROOT}/*) ;; *) exit ${OUTSIDE_WORKSPACE} ;; esac`;

// One record per line: type, size, name. A line break inside a name is shown as "?".
const LIST_SCRIPT = `${RESOLVE}
[ -d "$real" ] || exit ${WRONG_TYPE}
find "$real" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%f\\0' | head -z -n ${MAX_ENTRIES + 1} | tr '\\n' '?' | tr '\\0' '\\n'`;

// First line: the size. Then the first part of the file, base64 encoded.
const READ_SCRIPT = `${RESOLVE}
[ -f "$real" ] || exit ${WRONG_TYPE}
stat -c %s -- "$real"
head -c ${MAX_FILE_BYTES} -- "$real" | base64`;

/** Raster images only. SVG is a document that can run script, so it is shown as text. */
const IMAGE_SIGNATURES: ReadonlyArray<{ mediaType: string; matches(bytes: Uint8Array): boolean }> = [
  { mediaType: 'image/png', matches: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mediaType: 'image/jpeg', matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mediaType: 'image/gif', matches: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mediaType: 'image/webp',
    matches: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45,
  },
];

/** The media type of a raster image, judged by its content and never by its name. */
export function rasterImageType(bytes: Uint8Array): string | undefined {
  return IMAGE_SIGNATURES.find((signature) => signature.matches(bytes))?.mediaType;
}

/** Turns a client path into an absolute workspace path, or refuses it. Symbolic links are checked later, in the sandbox. */
export function workspacePath(relative: string): string {
  if (relative.length > MAX_PATH_CHARS || relative.includes('\0')) {
    throw new ApiError(400, 'invalid_path', 'That path is not valid.');
  }
  const absolute = posix.join(WORKSPACE_ROOT, relative);
  if (absolute !== WORKSPACE_ROOT && !absolute.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new ApiError(400, 'invalid_path', 'That path is outside the workspace.');
  }
  return absolute;
}

/** Decodes text that may have been cut in the middle of a character. */
function decodeText(bytes: Uint8Array, truncated: boolean): string | undefined {
  if (bytes.includes(0)) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let trim = 0; trim <= (truncated ? 3 : 0); trim += 1) {
    try {
      return decoder.decode(bytes.subarray(0, bytes.length - trim));
    } catch {
      // Not valid UTF-8 at this length.
    }
  }
  return undefined;
}

/**
 * What a chat's owner may see of its sandbox: its state, its files and where its preview is.
 * Everything read from a sandbox is produced by the agent and is treated as untrusted data.
 */
@Injectable()
export class WorkspaceService {
  private readonly logger = new Logger(WorkspaceService.name);

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
    @Inject(SandboxLifecycle) private readonly lifecycle: SandboxLifecycle,
  ) {}

  async sandbox(principal: Principal, chatId: string): Promise<SandboxView> {
    const { sandboxId, running } = await this.chatSandbox(principal, chatId);
    // The first turn of a chat creates its sandbox, and the chat learns the id once it exists.
    const lifecycle = await this.lifecycle.status(chatId);
    const absent: SandboxView = { status: running ? 'starting' : 'none', previewLive: false, lifecycle };
    if (sandboxId === null) return absent;
    try {
      const view = await this.sandboxes.inspect(sandboxId);
      if (view === undefined) return absent;
      if (view.state !== 'Running') {
        return { status: view.state === 'Pending' ? 'starting' : 'error', previewLive: false, lifecycle };
      }
      return { status: 'ready', previewLive: await this.answers(view.previewUrl), lifecycle };
    } catch (error) {
      this.logger.warn(`Sandbox ${sandboxId} could not be inspected: ${error instanceof Error ? error.name : 'unknown error'}`);
      return { status: 'error', previewLive: false, lifecycle };
    }
  }

  /**
   * Gives up the chat's saved workspace, so that its next turn starts with an empty one. For
   * the owner, when the saved copy cannot be restored and the chat would otherwise stay stuck.
   */
  async discardSaved(principal: Principal, chatId: string): Promise<SandboxView> {
    await this.chats.get(principal, chatId);
    await this.lifecycle.discardSaved(chatId);
    return this.sandbox(principal, chatId);
  }

  async list(principal: Principal, chatId: string, relative: string): Promise<WorkspaceListing> {
    const path = workspacePath(relative);
    const output = await this.inSandbox(principal, chatId, LIST_SCRIPT, path);
    const records = output.split('\n').filter((line) => line.length > 0);
    const entries = records.slice(0, MAX_ENTRIES).flatMap((record): WorkspaceEntry[] => {
      const [kind, size, ...rest] = record.split('\t');
      const name = rest.join('\t');
      if (name.length === 0) return [];
      const type = kind === 'd' ? 'directory' : kind === 'l' ? 'symlink' : kind === 'f' ? 'file' : undefined;
      if (type === undefined) return [];
      return [{ name, path: posix.relative(WORKSPACE_ROOT, posix.join(path, name)), type, size: Number(size) }];
    });
    entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { path: posix.relative(WORKSPACE_ROOT, path), entries, truncated: records.length > MAX_ENTRIES };
  }

  async read(principal: Principal, chatId: string, relative: string): Promise<WorkspaceFile> {
    const path = workspacePath(relative);
    const output = await this.inSandbox(principal, chatId, READ_SCRIPT, path);
    const firstBreak = output.indexOf('\n');
    const size = Number(output.slice(0, firstBreak));
    const bytes = new Uint8Array(Buffer.from(output.slice(firstBreak + 1), 'base64'));
    const truncated = size > bytes.length;
    const file = { path: posix.relative(WORKSPACE_ROOT, path), size, truncated };

    const mediaType = rasterImageType(bytes);
    if (mediaType !== undefined) {
      // Half an image cannot be shown.
      return truncated
        ? { ...file, kind: 'binary', mediaType, content: null }
        : { ...file, kind: 'image', mediaType, content: Buffer.from(bytes).toString('base64') };
    }
    const text = decodeText(bytes, truncated);
    return text === undefined
      ? { ...file, kind: 'binary', mediaType: null, content: null }
      : { ...file, kind: 'text', mediaType: 'text/plain', content: text };
  }

  private async chatSandbox(principal: Principal, chatId: string): Promise<{ sandboxId: string | null; running: boolean }> {
    // Scoped to the owner: someone else's chat is reported exactly like a missing one.
    await this.chats.get(principal, chatId);
    const { rows } = await this.database.query<{ sandboxId: string | null; running: boolean }>(
      `select sandbox_id as "sandboxId",
              exists (select 1 from turns where chat_id = chats.id and status in ('running', 'awaiting_answer')) as running
       from chats where id = $1 and owner_id = $2`,
      [chatId, principal.userId],
    );
    return rows[0] ?? { sandboxId: null, running: false };
  }

  /** Runs one of the read-only scripts in the chat's sandbox, with the path in `$P`. */
  private async inSandbox(principal: Principal, chatId: string, script: string, path: string): Promise<string> {
    const { sandboxId } = await this.chatSandbox(principal, chatId);
    const notReady = new ApiError(409, 'sandbox_not_ready', 'This chat has no running sandbox yet.');
    if (sandboxId === null) throw notReady;
    let session: OpenSandboxSession;
    try {
      session = await this.sandboxes.attach(sandboxId);
      // Reading the files is using the sandbox: it is not stopped for idleness meanwhile.
      this.lifecycle.touch(chatId);
    } catch {
      throw notReady;
    }
    try {
      const result = await session.run({ command: script, env: { P: path } });
      if (result.exitCode === 0) return result.stdout;
      if (result.exitCode === WRONG_TYPE) throw new ApiError(400, 'invalid_path', 'That path is not the right kind of entry.');
      // A missing path and one that leads out of the workspace get the same answer.
      if (result.exitCode === NOT_FOUND || result.exitCode === OUTSIDE_WORKSPACE) {
        throw new ApiError(404, 'file_not_found', 'That file or folder does not exist in the workspace.');
      }
      throw new ApiError(502, 'sandbox_error', 'The sandbox could not read that path.');
    } finally {
      void session.close().catch(() => undefined);
    }
  }

  /** Any HTTP answer at all means a server is listening. The response itself is discarded. */
  private async answers(url: string): Promise<boolean> {
    try {
      const response = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      return true;
    } catch {
      return false;
    }
  }
}
