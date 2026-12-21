import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type OpenSandboxSession, WORKSPACE_ROOT } from './opensandbox-session.js';

/**
 * A chat's workspace as one archive: how it leaves a sandbox and how it enters another.
 *
 * The archive is made and unpacked by `tar` inside a sandbox, as the sandbox user. The API
 * process only carries the bytes and checks them: it never unpacks an archive on the host, so a
 * hostile archive has nothing here to write to. What it could do inside the sandbox it is
 * unpacked in, that chat's own agent could already do there.
 *
 * Only `/workspace` is archived. The provider credential is never in a sandbox, and the agent's
 * own state (its session files, the bridge and its token) lives under the home directory, which
 * is left out: a new sandbox starts a new agent session.
 */
export const ARCHIVE_FORMAT = 'tar.gz/gnu/1';

export interface ArchiveLimits {
  /** Largest archive, compressed, that is carried through the API process. */
  maxArchiveBytes: number;
  /** Largest workspace, unpacked. Also the bound on decompression. */
  maxUnpackedBytes: number;
  maxEntries: number;
}

export interface ArchiveSummary {
  /** Files, directories and links. */
  entries: number;
  /** Bytes of file content, unpacked. */
  bytes: number;
  sha256: string;
}

/** Why an archive was refused or a workspace could not be moved. Names only, safe to show. */
export type ArchiveProblem =
  | 'workspace_too_large'
  | 'archive_too_large'
  | 'too_many_entries'
  | 'archive_unreadable'
  | 'unsafe_path'
  | 'unsafe_link'
  | 'unsupported_entry'
  | 'integrity_mismatch'
  | 'export_failed'
  | 'import_failed';

export class WorkspaceArchiveError extends Error {
  constructor(readonly problem: ArchiveProblem) {
    super(problem);
    this.name = 'WorkspaceArchiveError';
  }
}

const BLOCK = 512;
const MAX_PATH = 4096;

const text = (block: Uint8Array, start: number, length: number): string => {
  const end = block.subarray(start, start + length).indexOf(0);
  return Buffer.from(block.subarray(start, end < 0 ? start + length : start + end)).toString('utf8');
};

function size(block: Uint8Array): number {
  const field = block.subarray(124, 136);
  // GNU tar writes sizes of 8 GiB and more in binary; nothing that large is accepted here.
  if (((field[0] ?? 0) & 0x80) !== 0) throw new WorkspaceArchiveError('workspace_too_large');
  const value = Number.parseInt(text(field, 0, 12).trim() || '0', 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new WorkspaceArchiveError('archive_unreadable');
  return value;
}

/** A member name, relative to the workspace, or a refusal. */
function safePath(raw: string): string {
  if (raw.length === 0 || raw.length > MAX_PATH || raw.includes('\0') || raw.includes('\\')) throw new WorkspaceArchiveError('unsafe_path');
  if (posix.isAbsolute(raw)) throw new WorkspaceArchiveError('unsafe_path');
  const normal = posix.normalize(raw);
  if (normal === '..' || normal.startsWith('../') || raw.split('/').includes('..')) throw new WorkspaceArchiveError('unsafe_path');
  // A directory is written with a trailing slash, and the workspace itself as `./`.
  return normal === './' ? '.' : normal.replace(/\/$/, '');
}

/**
 * A hard link may only name another member of the archive. A symbolic link may name anything:
 * tools make them to places outside the workspace all the time (a virtual environment's
 * interpreter, a package store), and a link is only a name until something is written through
 * it, which `inspectArchive` refuses separately.
 */
function checkLink(target: string, hard: boolean): void {
  if (target.length === 0 || target.length > MAX_PATH || target.includes('\0')) throw new WorkspaceArchiveError('unsafe_link');
  if (!hard) return;
  if (posix.isAbsolute(target)) throw new WorkspaceArchiveError('unsafe_link');
  const resolved = posix.normalize(target);
  if (resolved === '..' || resolved.startsWith('../')) throw new WorkspaceArchiveError('unsafe_link');
}

/**
 * Checks an archive without unpacking it anywhere: its size, how much it unpacks to, and every
 * member's kind, name and link target. Only what `tar --format=gnu` writes for regular files,
 * directories and links is accepted; devices, pipes, sparse files and extended headers are not.
 * No member may be stored beneath a symbolic link of the same archive: that is how an archive
 * writes outside the directory it is unpacked in.
 */
export function inspectArchive(archive: Uint8Array, limits: ArchiveLimits): ArchiveSummary {
  if (archive.byteLength > limits.maxArchiveBytes) throw new WorkspaceArchiveError('archive_too_large');
  let tar: Buffer;
  try {
    // Headers and padding come on top of the content, so the bound leaves room for them.
    tar = gunzipSync(archive, { maxOutputLength: limits.maxUnpackedBytes + limits.maxEntries * 3 * BLOCK + 2 * BLOCK });
  } catch (error) {
    throw new WorkspaceArchiveError((error as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE' ? 'workspace_too_large' : 'archive_unreadable');
  }
  let entries = 0;
  let bytes = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  const names: string[] = [];
  const links = new Set<string>();
  for (let offset = 0; offset + BLOCK <= tar.byteLength; ) {
    const header = tar.subarray(offset, offset + BLOCK);
    // Two empty blocks end an archive; anything after them is padding.
    if (header.every((byte) => byte === 0)) break;
    const length = size(header);
    const body = offset + BLOCK;
    const next = body + Math.ceil(length / BLOCK) * BLOCK;
    if (next > tar.byteLength) throw new WorkspaceArchiveError('archive_unreadable');
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === 'L' || type === 'K') {
      // The name of the next member, when it does not fit a header.
      if (length > MAX_PATH + 1) throw new WorkspaceArchiveError(type === 'L' ? 'unsafe_path' : 'unsafe_link');
      const value = text(tar, body, length);
      if (type === 'L') longName = value;
      else longLink = value;
      offset = next;
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = safePath(longName ?? (prefix === '' ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`));
    const link = longLink ?? text(header, 157, 100);
    longName = undefined;
    longLink = undefined;
    if (type === '0' || type === '\0') bytes += length;
    else if (type === '5') {
      if (length !== 0) throw new WorkspaceArchiveError('archive_unreadable');
    } else if (type === '2' || type === '1') {
      checkLink(link, type === '1');
      if (type === '2') links.add(name);
    } else throw new WorkspaceArchiveError('unsupported_entry');
    names.push(name);
    // The workspace directory itself is a member (`./`) and not a thing in it.
    if (name !== '.') entries += 1;
    if (entries > limits.maxEntries) throw new WorkspaceArchiveError('too_many_entries');
    if (bytes > limits.maxUnpackedBytes) throw new WorkspaceArchiveError('workspace_too_large');
    offset = next;
  }
  if (links.size > 0) {
    for (const name of names) {
      for (let cut = name.indexOf('/'); cut >= 0; cut = name.indexOf('/', cut + 1)) {
        if (links.has(name.slice(0, cut))) throw new WorkspaceArchiveError('unsafe_path');
      }
    }
  }
  return { entries, bytes, sha256: createHash('sha256').update(archive).digest('hex') };
}

const temporary = (kind: string): string => `/tmp/incorta-${kind}-${randomBytes(8).toString('hex')}.tgz`;

/** Counts what is in the workspace, the way `inspectArchive` counts an archive of it. */
async function countEntries(sandbox: OpenSandboxSession): Promise<number> {
  const counted = await sandbox.run({ command: `find ${WORKSPACE_ROOT} -xdev -mindepth 1 | wc -l` });
  const value = Number.parseInt(counted.stdout.trim(), 10);
  if (counted.exitCode !== 0 || !Number.isSafeInteger(value)) throw new WorkspaceArchiveError('import_failed');
  return value;
}

/**
 * Packs `/workspace` inside the sandbox and returns the checked archive. Nothing in the sandbox
 * is changed except a temporary file, which is removed.
 */
export async function exportWorkspace(sandbox: OpenSandboxSession, limits: ArchiveLimits): Promise<{ archive: Uint8Array; summary: ArchiveSummary }> {
  const measured = await sandbox.run({ command: `du -sk -x ${WORKSPACE_ROOT} | cut -f1` });
  const kilobytes = Number.parseInt(measured.stdout.trim(), 10);
  if (measured.exitCode !== 0 || !Number.isSafeInteger(kilobytes)) throw new WorkspaceArchiveError('export_failed');
  // Disk usage counts blocks, so a small workspace of many files reads larger than its content: only a clear excess stops here.
  if (kilobytes * 1024 > limits.maxUnpackedBytes * 2) throw new WorkspaceArchiveError('workspace_too_large');
  const path = temporary('export');
  try {
    // Exit status 1 means a file changed while it was read, which a running dev server can cause.
    const packed = await sandbox.run({
      command: `tar --format=gnu --numeric-owner --one-file-system -czf ${path} -C ${WORKSPACE_ROOT} . ; code=$?; [ "$code" -le 1 ] && stat -c %s ${path}`,
    });
    const length = Number.parseInt(packed.stdout.trim(), 10);
    if (packed.exitCode !== 0 || !Number.isSafeInteger(length)) throw new WorkspaceArchiveError('export_failed');
    if (length > limits.maxArchiveBytes) throw new WorkspaceArchiveError('archive_too_large');
    const archive = await sandbox.readBinaryFile({ path });
    if (archive === null || archive.byteLength !== length) throw new WorkspaceArchiveError('export_failed');
    return { archive, summary: inspectArchive(archive, limits) };
  } finally {
    await Promise.resolve(sandbox.run({ command: `rm -f ${path}` })).catch(() => undefined);
  }
}

/**
 * Unpacks a checked archive into the empty workspace of another sandbox, as the sandbox user,
 * and confirms that everything arrived. The archive is checked again here, against the hash it
 * is expected to have, so nothing that was altered on the way is unpacked.
 */
export async function importWorkspace(sandbox: OpenSandboxSession, archive: Uint8Array, expected: Pick<ArchiveSummary, 'sha256'>, limits: ArchiveLimits): Promise<ArchiveSummary> {
  const summary = inspectArchive(archive, limits);
  if (summary.sha256 !== expected.sha256) throw new WorkspaceArchiveError('integrity_mismatch');
  if (summary.entries === 0) return summary;
  const path = temporary('import');
  try {
    await sandbox.writeBinaryFile({ path, content: archive });
    const unpacked = await sandbox.run({ command: `tar --no-same-owner -xzf ${path} -C ${WORKSPACE_ROOT}` });
    if (unpacked.exitCode !== 0) throw new WorkspaceArchiveError('import_failed');
    if ((await countEntries(sandbox)) !== summary.entries) throw new WorkspaceArchiveError('import_failed');
    return summary;
  } finally {
    await Promise.resolve(sandbox.run({ command: `rm -f ${path}` })).catch(() => undefined);
  }
}

/**
 * A fingerprint of everything in the workspace: kind, size, modification time and name of every
 * entry. Two equal fingerprints, taken before and after an agent ran, are the evidence that it
 * changed no file. Taken by the sandbox's command daemon, not by the agent.
 */
export async function workspaceFingerprint(sandbox: OpenSandboxSession): Promise<string | undefined> {
  const listed = await Promise.resolve(
    sandbox.run({ command: `find ${WORKSPACE_ROOT} -xdev -printf '%y %s %T@ %p\\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1` }),
  ).catch(() => undefined);
  const value = listed?.stdout.trim();
  return listed?.exitCode === 0 && value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}
