import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { formatLimit, importExclusion, MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, type SkillFileInput } from './skill-package.js';

/**
 * Reads a skill from a directory on the host, for the import command.
 *
 * It reads regular text files and nothing else. A symbolic link, a junction, a device or a file
 * that is not UTF-8 stops the read. Nothing found in the directory is ever run, imported as
 * code or handed to an interpreter: file contents only ever become strings.
 */

export interface SkillDirectoryOptions {
  /** Take SKILL.md alone. */
  onlySkillMd: boolean;
  /** Paths below the directory, with `/` between segments, to leave out as well: a file, or a directory with all it holds. */
  exclude: ReadonlyArray<string>;
}

/** Something left out. Its content was not read: only its name and size are known. */
export interface ExcludedEntry {
  /** A directory ends with `/`. */
  path: string;
  /** Regular files in it; 1 for a file. */
  files: number;
  bytes: number;
  reason: string;
}

export interface SkillDirectory {
  skillMd: string;
  /** In a fixed order, whatever the host. */
  files: SkillFileInput[];
  excluded: ExcludedEntry[];
}

/** Bytes as text, or a refusal: a file that is not UTF-8 is not something a skill may contain. */
function decode(bytes: Uint8Array, shown: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${shown} is not UTF-8 text. Nothing was imported.`);
  }
}

/**
 * Reads one regular file. `lstat` does not follow links, so a link is seen as a link and
 * refused; the resolved location is compared as well, so a link or junction anywhere above
 * the file cannot lead the read out of the directory that was named.
 */
async function readText(root: string, segments: ReadonlyArray<string>): Promise<string> {
  const shown = segments.join('/');
  const path = join(root, ...segments);
  const stats = await lstat(path);
  if (!stats.isFile()) throw new Error(`${shown} is not a regular file. Nothing was imported.`);
  if (stats.size > MAX_SKILL_FILE_BYTES) throw new Error(`${shown} is larger than ${formatLimit(MAX_SKILL_FILE_BYTES)}. Nothing was imported.`);
  if ((await realpath(path)) !== path) throw new Error(`${shown} is reached through a link or under another name. Nothing was imported.`);
  return decode(await readFile(path), shown);
}

/** Counts what a directory that is left out holds, by name and size alone. Links are not followed and nothing is opened. */
async function measure(path: string): Promise<{ files: number; bytes: number }> {
  const total = { files: 0, bytes: 0 };
  for (const name of await readdir(path)) {
    const stats = await lstat(join(path, name));
    if (stats.isDirectory()) {
      const below = await measure(join(path, name));
      total.files += below.files;
      total.bytes += below.bytes;
    } else if (stats.isFile()) {
      total.files += 1;
      total.bytes += stats.size;
    }
  }
  return total;
}

interface Walk {
  root: string;
  exclude: ReadonlySet<string>;
  /** The paths of `exclude` that were met. */
  met: Set<string>;
  files: SkillFileInput[];
  excluded: ExcludedEntry[];
  bytes: number;
}

/** Collects the supporting files below the root, in a fixed order, with `/` between path segments on every host. */
async function collect(walk: Walk, segments: ReadonlyArray<string>): Promise<void> {
  const names = (await readdir(join(walk.root, ...segments))).sort();
  for (const name of names) {
    const below = [...segments, name];
    const shown = below.join('/');
    const path = join(walk.root, ...below);
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) throw new Error(`${shown} is a symbolic link. Links are never followed; nothing was imported.`);
    if (!stats.isFile() && !stats.isDirectory()) throw new Error(`${shown} is not a regular file or a directory. Nothing was imported.`);
    if (segments.length === 0 && name === 'SKILL.md') continue;

    const named = walk.exclude.has(shown);
    if (named) walk.met.add(shown);
    // A directory is asked about as a file inside it would be, so a test or cache folder is left out whole.
    const reason = named ? 'left out by --exclude' : importExclusion(stats.isDirectory() ? `${shown}/x` : shown);
    if (reason !== undefined) {
      const size = stats.isDirectory() ? await measure(path) : { files: 1, bytes: stats.size };
      walk.excluded.push({ path: stats.isDirectory() ? `${shown}/` : shown, ...size, reason });
      continue;
    }
    if (stats.isDirectory()) {
      await collect(walk, below);
      continue;
    }
    // Stop reading as soon as the package cannot be accepted any more.
    if (walk.files.length >= MAX_SKILL_FILES) throw new Error(`The directory has more than ${MAX_SKILL_FILES} supporting files. Nothing was imported.`);
    const content = await readText(walk.root, below);
    walk.bytes += Buffer.byteLength(content, 'utf8');
    if (walk.bytes > MAX_SKILL_BYTES) throw new Error(`The skill is larger than ${formatLimit(MAX_SKILL_BYTES)} in total. Nothing was imported.`);
    walk.files.push({ path: shown, content });
  }
}

/**
 * Reads SKILL.md and the supporting files of the directory. Python caches, compiled files,
 * test folders with their fixtures and hidden entries are left out and listed; so is whatever
 * `exclude` names. What is returned still has to pass `validatePackage`.
 */
export async function readSkillDirectory(directory: string, options: SkillDirectoryOptions): Promise<SkillDirectory> {
  const rootStats = await lstat(directory);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) throw new Error('The path given is not a directory. Nothing was imported.');
  const root = await realpath(directory);

  const skillMd = await readText(root, ['SKILL.md']);
  const walk: Walk = { root, exclude: new Set(options.exclude), met: new Set(), files: [], excluded: [], bytes: Buffer.byteLength(skillMd, 'utf8') };
  if (!options.onlySkillMd) {
    await collect(walk, []);
    // A path that matched nothing is most likely mistyped, and the file it meant would be imported unnoticed.
    const unmet = options.exclude.filter((path) => !walk.met.has(path));
    if (unmet.length > 0) throw new Error(`Nothing in the directory is named ${unmet.join(', ')}. Nothing was imported.`);
  }
  return { skillMd, files: walk.files, excluded: walk.excluded };
}
