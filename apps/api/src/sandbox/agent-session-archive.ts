import { randomBytes } from 'node:crypto';
import type { AgentId } from '../agents/catalog.js';
import { type OpenSandboxSession, SANDBOX_USER, WORKSPACE_ROOT } from './opensandbox-session.js';
import { type ArchiveLimits, type ArchiveSummary, inspectArchive, WorkspaceArchiveError } from './workspace-archive.js';

/**
 * An agent's own conversation as an archive of its own, so that a new sandbox can continue it.
 *
 * Only the files of that one conversation are taken, by name. The agent's settings, its sign-in
 * file, its logs and everything of the bridge that drives it (address, private key, environment)
 * stay behind. Like a workspace archive it is made and unpacked by `tar` inside a sandbox and
 * only checked here; the check also holds every member to the one place this agent keeps this
 * conversation in, so an archive cannot write anywhere else.
 */
export const SESSION_FORMAT = 'agent-session/tar.gz/1';

/** A conversation is text. One that is larger than this is not saved, and the transcript is used instead. */
const LIMITS: ArchiveLimits = { maxArchiveBytes: 16 * 1024 * 1024, maxUnpackedBytes: 64 * 1024 * 1024, maxEntries: 500 };
/** For each step inside the sandbox: a session that takes longer must not hold up the workspace or the turn. */
const STEP_TIMEOUT_MS = 20_000;

/** A saved conversation, as it is handed to the runner. */
export interface SavedAgentSession {
  agentId: AgentId;
  /** The agent's own name for the conversation. */
  nativeId: string;
  archive: Uint8Array;
  sha256: string;
}

interface SessionFiles {
  /** The field of the adapter's resume state that names the conversation. */
  idField: string;
  /** What such a name looks like. Names are put into shell commands and patterns, so nothing else is accepted. */
  id: RegExp;
  /** Prints the conversation's files, each ended by a NUL, relative to the home directory. */
  list(id: string): string;
  /** The names an archive of this conversation may hold. */
  allowed(id: string): RegExp;
  /** Succeeds when the unpacked files are a conversation the agent can continue. */
  accept(id: string): string;
  /** What to remove when they are not: a new session must not trip over them. */
  discard: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Exits with an error unless every line of the files read from standard input's list is JSON. */
const JSON_LINES = `xargs -0 node -e 'const f=process.argv.slice(1);if(!f.length)process.exit(1);for(const p of f)for(const l of require("fs").readFileSync(p,"utf8").trimEnd().split("\\n"))JSON.parse(l)'`;

const CLAUDE_DIRECTORY = '.claude/projects/-workspace';
const claudeConversation = (id: string): string => `find ${CLAUDE_DIRECTORY} -maxdepth 1 -type f -name '${id}.jsonl' -print0`;
const codexConversation = (id: string): string => `find .codex/sessions -type f -name 'rollout-*-${id}.jsonl' -print0`;

const OPENCODE_DIRECTORY = '.local/share/opencode';
const OPENCODE_EXPORT = `${OPENCODE_DIRECTORY}/session-export.json`;
/** The settings of a project in the workspace, and its plugins, have no part in moving a conversation. */
const OPENCODE = `OPENCODE_DISABLE_PROJECT_CONFIG=1 ${SANDBOX_USER.home}/.ai-sdk-harness/.harness-bootstrap/opencode/node_modules/.bin/opencode`;

const SESSIONS: Readonly<Record<AgentId, SessionFiles>> = {
  'claude-code': {
    idField: 'claudeSessionId',
    id: UUID,
    // The conversation, and beside it a directory of the same name with its subagents and long tool results.
    list: (id) => `find ${CLAUDE_DIRECTORY} -type f '(' -path '${CLAUDE_DIRECTORY}/${id}.jsonl' -o -path '${CLAUDE_DIRECTORY}/${id}/*' ')' -print0`,
    allowed: (id) => new RegExp(`^\\.claude/projects/-workspace/${id}(\\.jsonl|/[\\w./-]+)$`),
    accept: (id) => `${claudeConversation(id)} | ${JSON_LINES}`,
    discard: `rm -rf ${CLAUDE_DIRECTORY}`,
  },
  codex: {
    idField: 'threadId',
    id: UUID,
    list: codexConversation,
    allowed: (id) => new RegExp(`^\\.codex/sessions/\\d{4}/\\d{2}/\\d{2}/rollout-[\\dT:-]+-${id}\\.jsonl$`),
    accept: (id) => `${codexConversation(id)} | ${JSON_LINES}`,
    discard: 'rm -rf .codex/sessions',
  },
  opencode: {
    idField: 'openCodeSessionId',
    id: /^ses_[0-9A-Za-z]{10,60}$/,
    // OpenCode keeps every conversation in one database, next to tables for accounts and
    // credentials. Its own export writes one conversation and none of those.
    list: (id) => `${OPENCODE} export ${id} --pure > ${OPENCODE_EXPORT} && printf '%s\\0' ${OPENCODE_EXPORT}`,
    allowed: () => /^\.local\/share\/opencode\/session-export\.json$/,
    // Asked of the database afterwards: OpenCode starts an empty conversation, and says nothing, when it does not find the one it was told to continue.
    accept: (id) =>
      `(cd ${WORKSPACE_ROOT} && ${OPENCODE} import ${SANDBOX_USER.home}/${OPENCODE_EXPORT} --pure) >/dev/null && rm -f ${OPENCODE_EXPORT} && ` +
      `python3 -c 'import sqlite3,sys; sys.exit(0 if sqlite3.connect("${OPENCODE_DIRECTORY}/opencode.db").execute("select count(*) from message where session_id = ?", ("${id}",)).fetchone()[0] > 0 else 1)'`,
    discard: `rm -f ${OPENCODE_EXPORT} ${OPENCODE_DIRECTORY}/opencode.db*`,
  },
};

/** The conversation a chat's stored agent state names, or undefined when it names none. */
export function nativeSessionId(agentId: AgentId, state: unknown): string | undefined {
  const { idField, id } = SESSIONS[agentId];
  const data = (state as { data?: Record<string, unknown> | null } | null | undefined)?.data;
  const value = data?.[idField];
  return typeof value === 'string' && id.test(value) ? value : undefined;
}

/** The adapter's resume state for a conversation whose files are in the sandbox: its name, and nothing about an earlier process. */
export function resumeStateOf({ agentId, nativeId }: Pick<SavedAgentSession, 'agentId' | 'nativeId'>): Record<string, unknown> {
  return { type: 'resume-session', harnessId: agentId, specificationVersion: 'harness-v1', data: { [SESSIONS[agentId].idField]: nativeId } };
}

/** Checks an archive of a conversation: the checks of a workspace archive, plain files only, and only this conversation's. */
export function inspectSessionArchive(archive: Uint8Array, agentId: AgentId, nativeId: string): ArchiveSummary {
  if (!SESSIONS[agentId].id.test(nativeId)) throw new WorkspaceArchiveError('unsafe_path');
  const allowed = SESSIONS[agentId].allowed(nativeId);
  const summary = inspectArchive(archive, LIMITS, (name, isFile) => isFile && allowed.test(name));
  if (summary.entries === 0) throw new WorkspaceArchiveError('archive_unreadable');
  return summary;
}

const temporary = (): string => `/tmp/incorta-session-${randomBytes(8).toString('hex')}.tgz`;

/** Runs in the home directory. `pipefail`, so that a listing that failed is not taken for an empty one. */
const inHome = (sandbox: OpenSandboxSession, command: string) =>
  sandbox.run({ command: `bash -c ${quoted(`set -o pipefail; cd ${SANDBOX_USER.home} && ${command}`)}`, abortSignal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Packs one conversation inside the sandbox and returns the checked archive. The conversation itself is not changed. */
export async function exportAgentSession(sandbox: OpenSandboxSession, agentId: AgentId, nativeId: string): Promise<{ archive: Uint8Array; summary: ArchiveSummary }> {
  const path = temporary();
  try {
    const packed = await inHome(
      sandbox,
      `${SESSIONS[agentId].list(nativeId)} | tar --format=gnu --numeric-owner --no-recursion --null -czf ${path} -T - && stat -c %s ${path}`,
    );
    const length = Number.parseInt(packed.stdout.trim(), 10);
    if (packed.exitCode !== 0 || !Number.isSafeInteger(length)) throw new WorkspaceArchiveError('export_failed');
    if (length > LIMITS.maxArchiveBytes) throw new WorkspaceArchiveError('archive_too_large');
    const archive = await sandbox.readBinaryFile({ path });
    if (archive === null || archive.byteLength !== length) throw new WorkspaceArchiveError('export_failed');
    return { archive, summary: inspectSessionArchive(archive, agentId, nativeId) };
  } finally {
    await Promise.resolve(inHome(sandbox, `rm -f ${path} ${OPENCODE_EXPORT}`)).catch(() => undefined);
  }
}

/**
 * Puts a saved conversation where its agent looks for it, in a sandbox no agent has run in yet,
 * and checks that the agent can continue it. Throws otherwise, with nothing of it left behind.
 */
export async function importAgentSession(sandbox: OpenSandboxSession, { agentId, nativeId, archive, sha256 }: SavedAgentSession): Promise<void> {
  if (inspectSessionArchive(archive, agentId, nativeId).sha256 !== sha256) throw new WorkspaceArchiveError('integrity_mismatch');
  const path = temporary();
  try {
    await sandbox.writeBinaryFile({ path, content: archive });
    const unpacked = await inHome(sandbox, `tar --no-same-owner -xzf ${path} && ${SESSIONS[agentId].accept(nativeId)}`);
    if (unpacked.exitCode !== 0) throw new WorkspaceArchiveError('import_failed');
  } catch (error) {
    await Promise.resolve(inHome(sandbox, SESSIONS[agentId].discard)).catch(() => undefined);
    throw error;
  } finally {
    await Promise.resolve(inHome(sandbox, `rm -f ${path}`)).catch(() => undefined);
  }
}
