/**
 * Imports a skill from a directory on the host as a new version, exactly as the control
 * center's import would: the same checks, the same storage, the same audit record.
 *
 *   pnpm --filter @incorta/api skills:import <directory> [--note "..."] [--only-skill-md]
 *
 * It reads regular text files and nothing else. A symbolic link, a junction, a device or a file
 * that is not UTF-8 stops the import; nothing found in the directory is ever run. The new
 * version is not given to any agent until an administrator activates it in the control center.
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAppConfig } from '../src/config/app-config.js';
import { Database } from '../src/database/database.js';
import { MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, type SkillFileInput, validatePackage } from '../src/skills/skill-package.js';
import { SkillsService } from '../src/skills/skills.service.js';

const USAGE = 'Usage: pnpm --filter @incorta/api skills:import <directory> [--note "..."] [--only-skill-md]';
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['__pycache__']);

interface Options {
  directory: string;
  note: string;
  onlySkillMd: boolean;
}

function readOptions(args: ReadonlyArray<string>): Options | undefined {
  let directory: string | undefined;
  let note = '';
  let onlySkillMd = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--only-skill-md') onlySkillMd = true;
    else if (arg === '--note') {
      const value = args[index + 1];
      if (value === undefined) return undefined;
      note = value;
      index += 1;
    } else if (arg.startsWith('--') || directory !== undefined) return undefined;
    else directory = arg;
  }
  return directory === undefined ? undefined : { directory, note, onlySkillMd };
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
  if (stats.size > MAX_SKILL_FILE_BYTES) throw new Error(`${shown} is larger than 256 KiB. Nothing was imported.`);
  if ((await realpath(path)) !== join(root, ...segments)) throw new Error(`${shown} is reached through a link or under another name. Nothing was imported.`);
  return decode(await readFile(path), shown);
}

/** Collects the supporting files below the root, in a fixed order, with `/` between path segments on every host. */
async function collect(root: string, segments: ReadonlyArray<string>, files: SkillFileInput[], budget: { bytes: number }): Promise<void> {
  const names = (await readdir(join(root, ...segments))).sort();
  for (const name of names) {
    const below = [...segments, name];
    const shown = below.join('/');
    const stats = await lstat(join(root, ...below));
    if (stats.isSymbolicLink()) throw new Error(`${shown} is a symbolic link. Links are never followed; nothing was imported.`);
    if (name.startsWith('.')) {
      console.log(`Skipped ${shown}: hidden files are not part of a skill.`);
      continue;
    }
    if (stats.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(name)) console.log(`Skipped ${shown}: caches are not part of a skill.`);
      else await collect(root, below, files, budget);
      continue;
    }
    if (!stats.isFile()) throw new Error(`${shown} is not a regular file or a directory. Nothing was imported.`);
    if (segments.length === 0 && name === 'SKILL.md') continue;
    // Stop reading as soon as the package cannot be accepted any more.
    if (files.length >= MAX_SKILL_FILES) throw new Error(`The directory has more than ${MAX_SKILL_FILES} supporting files. Nothing was imported.`);
    const content = await readText(root, below);
    budget.bytes += Buffer.byteLength(content, 'utf8');
    if (budget.bytes > MAX_SKILL_BYTES) throw new Error('The skill is larger than 1 MiB in total. Nothing was imported.');
    files.push({ path: shown, content });
  }
}

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {
  // The variables may already be in the environment.
}

const options = readOptions(process.argv.slice(2));
if (options === undefined) {
  console.error(USAGE);
  process.exit(1);
}

let database: Database | undefined;
try {
  // pnpm runs the command in the package's directory; a relative path is meant from where it was typed.
  const named = resolve(process.env['INIT_CWD'] ?? process.cwd(), options.directory);
  const rootStats = await lstat(named);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) throw new Error('The path given is not a directory. Nothing was imported.');
  const root = await realpath(named);

  const skillMd = await readText(root, ['SKILL.md']);
  const files: SkillFileInput[] = [];
  if (!options.onlySkillMd) await collect(root, [], files, { bytes: Buffer.byteLength(skillMd, 'utf8') });
  // Checked before the database is touched, so a refused package needs no connection at all.
  validatePackage({ skillMd, files });

  database = new Database(loadAppConfig());
  await database.migrate();
  const { skill, version } = await new SkillsService(database).importVersionAs(null, { skillMd, files, note: options.note });
  const stored = skill.versions.find((candidate) => candidate.version === version);
  console.log(`Imported ${skill.name} version ${version}.`);
  console.log(`  content hash  ${stored?.contentHash ?? 'unknown'}`);
  console.log(`  size          ${stored?.bytes ?? 0} bytes: SKILL.md and ${stored?.fileCount ?? 0} supporting files`);
  console.log(
    skill.activeVersion === version && skill.enabled
      ? '  It is the active version.'
      : `  Not in use yet: activate version ${version}${skill.enabled ? '' : ' and enable the skill'} in the control center.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The skill was not imported.');
  process.exitCode = 1;
} finally {
  await database?.close();
}
