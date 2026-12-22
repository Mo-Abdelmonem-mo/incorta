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
 * is left out. The agent's conversation is saved separately: see `agent-session-archive.ts`.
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

/**
 * A number field as tar writes it: octal digits, spaces before them at most, and only padding
 * after. Readers disagree about anything else (GNU tar skips a leading NUL and reads on), so
 * anything else is refused.
 */
function octal(field: Uint8Array): number {
  const digits = /^ *([0-7]+)[ \0]*$/.exec(Buffer.from(field).toString('latin1'))?.[1];
  if (digits === undefined) throw new WorkspaceArchiveError('archive_unreadable');
  const value = Number.parseInt(digits, 8);
  if (!Number.isSafeInteger(value)) throw new WorkspaceArchiveError('archive_unreadable');
  return value;
}

function size(block: Uint8Array): number {
  const field = block.subarray(124, 136);
  // GNU tar writes sizes of 8 GiB and more in binary; nothing that large is accepted here.
  if (((field[0] ?? 0) & 0x80) !== 0) throw new WorkspaceArchiveError('workspace_too_large');
  return octal(field);
}

/**
 * A header whose checksum is wrong is not a header to tar: it skips forward to the next block
 * that is one, which may lie in what the header before it called content. Such an archive is
 * refused, so that tar reads the same members that were checked here.
 */
function checkChecksum(block: Uint8Array): void {
  let sum = 8 * 0x20;
  for (let index = 0; index < BLOCK; index += 1) if (index < 148 || index >= 156) sum += block[index] ?? 0;
  if (octal(block.subarray(148, 156)) !== sum) throw new WorkspaceArchiveError('archive_unreadable');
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
 * A symbolic link may name anything: tools make them to places outside the workspace all the
 * time (a virtual environment's interpreter, a package store), and a link is only a name until
 * something is written through it, which `inspectArchive` refuses separately.
 *
 * A hard link may only name a file of the same archive, and its target is returned in the form
 * member names have so that `inspectArchive` can hold it to that once every member is known.
 */
function checkLink(target: string, hard: boolean): string | undefined {
  if (target.length === 0 || target.length > MAX_PATH || target.includes('\0')) throw new WorkspaceArchiveError('unsafe_link');
  if (!hard) return undefined;
  try {
    return safePath(target);
  } catch {
    throw new WorkspaceArchiveError('unsafe_link');
  }
}

/**
 * Checks an archive without unpacking it anywhere: its size, how much it unpacks to, and every
 * member's kind, name and link target. Only what `tar --format=gnu` writes for regular files,
 * directories and links is accepted; devices, pipes, sparse files and extended headers are not.
 * No member may be stored beneath a symbolic link of the same archive: that is how an archive
 * writes outside the directory it is unpacked in. For the same reason a hard link must name a
 * regular file of the archive (or another hard link), by a path that passes through no symbolic
 * link. A hard link to a symbolic link itself is refused too, although tar can write one: a
 * workspace that holds two hard-linked names of one symbolic link cannot be saved.
 *
 * The archive is read the way the `tar` that unpacks it reads it, and where the two could
 * differ it is refused: a header with a wrong checksum, a number that is not plain octal, a
 * file or link whose name ends in a slash, and anything but zeros after the first empty block.
 *
 * `allow` narrows further what the archive may hold; a member it does not name is refused.
 */
export function inspectArchive(archive: Uint8Array, limits: ArchiveLimits, allow?: (name: string, isFile: boolean) => boolean): ArchiveSummary {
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
  /** What a hard link may name: regular files and other hard links. */
  const files = new Set<string>();
  const hardTargets: string[] = [];
  let offset = 0;
  while (offset + BLOCK <= tar.byteLength) {
    const header = tar.subarray(offset, offset + BLOCK);
    // An empty block ends the archive. GNU tar 1.35 stops at the first one as well, but a tar
    // told to ignore them reads on, so nothing but zeros may follow: see below.
    if (header.every((byte) => byte === 0)) break;
    const length = size(header);
    checkChecksum(header);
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
    // tar reads the prefix field as part of the name in a POSIX header only; in the GNU header it writes, those bytes are something else.
    const prefix = text(header, 257, 6) === 'ustar' && header[262] === 0 ? text(header, 345, 155) : '';
    const rawName = longName ?? (prefix === '' ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`);
    // tar makes a directory of anything whose name ends in a slash, and then reads what a file would have had as content as the next header.
    if (type !== '5' && rawName.endsWith('/')) throw new WorkspaceArchiveError('unsupported_entry');
    const name = safePath(rawName);
    const link = longLink ?? text(header, 157, 100);
    longName = undefined;
    longLink = undefined;
    if (type === '0' || type === '\0') {
      bytes += length;
      files.add(name);
    } else if (type === '5') {
      if (length !== 0) throw new WorkspaceArchiveError('archive_unreadable');
    } else if (type === '2' || type === '1') {
      // tar writes no size for a link, and readers differ on what one would mean.
      if (length !== 0) throw new WorkspaceArchiveError('archive_unreadable');
      const target = checkLink(link, type === '1');
      if (target === undefined) links.add(name);
      else {
        hardTargets.push(target);
        files.add(name);
      }
    } else throw new WorkspaceArchiveError('unsupported_entry');
    if (allow?.(name, type === '0' || type === '\0') === false) throw new WorkspaceArchiveError('unsafe_path');
    names.push(name);
    // The workspace directory itself is a member (`./`) and not a thing in it.
    if (name !== '.') entries += 1;
    if (entries > limits.maxEntries) throw new WorkspaceArchiveError('too_many_entries');
    if (bytes > limits.maxUnpackedBytes) throw new WorkspaceArchiveError('workspace_too_large');
    offset = next;
  }
  // Whatever was not read as a member must be padding. A member after an empty block, or a
  // name announced for a member that never came, is something tar might read and this did not.
  if (longName !== undefined || longLink !== undefined) throw new WorkspaceArchiveError('archive_unreadable');
  if (!tar.subarray(offset).every((byte) => byte === 0)) throw new WorkspaceArchiveError('archive_unreadable');
  const beneathLink = (path: string): boolean => {
    for (let cut = path.indexOf('/'); cut >= 0; cut = path.indexOf('/', cut + 1)) {
      if (links.has(path.slice(0, cut))) return true;
    }
    return false;
  };
  // Checked only now: the symbolic link can come after the member that names it.
  for (const name of names) if (beneathLink(name)) throw new WorkspaceArchiveError('unsafe_path');
  for (const target of hardTargets) {
    // A name can be a file and, by a later member, a symbolic link: tar would have replaced the file.
    if (!files.has(target) || links.has(target) || beneathLink(target)) throw new WorkspaceArchiveError('unsafe_link');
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
 *
 * The temporary file belongs to the sandbox user, so code in the sandbox could replace it
 * between `tar` and the read. Nothing is taken on its word: the bytes that were read are the
 * bytes that are checked, and the hash in the summary is computed here, over those same bytes.
 * The size the sandbox reported only catches a read that was cut short.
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
    const unpacked = await sandbox.run({ command: `tar --no-same-owner --no-overwrite-dir -xzf ${path} -C ${WORKSPACE_ROOT}` });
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
