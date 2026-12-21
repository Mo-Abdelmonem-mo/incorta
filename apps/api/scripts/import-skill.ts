/**
 * Imports a skill from a directory on the host as a new version, exactly as the control
 * center's import would: the same checks, the same storage, the same audit record.
 *
 *   pnpm --filter @incorta/api skills:import <directory> [--note "..."] [--only-skill-md] [--exclude <path>]... [--dry-run]
 *
 * It reads regular text files and nothing else. A symbolic link, a junction, a device or a file
 * that is not UTF-8 stops the import; nothing found in the directory is ever run. Python caches,
 * compiled files, test folders with their fixtures and hidden entries are left out and listed by
 * name and size. The new version is not given to any agent until an administrator activates it
 * in the control center.
 *
 * With --dry-run the package is read and checked and its manifest is printed: every path with
 * its size and SHA-256, the totals and the content hash the version would have. Nothing is
 * stored, and neither the environment file nor the database is opened.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSkillDirectory } from '../src/skills/skill-directory.js';
import { formatLimit, MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, validatePackage } from '../src/skills/skill-package.js';

const USAGE = 'Usage: pnpm --filter @incorta/api skills:import <directory> [--note "..."] [--only-skill-md] [--exclude <path>]... [--dry-run]';

interface Options {
  directory: string;
  note: string;
  onlySkillMd: boolean;
  exclude: string[];
  dryRun: boolean;
}

function readOptions(args: ReadonlyArray<string>): Options | undefined {
  let directory: string | undefined;
  let note = '';
  let onlySkillMd = false;
  let dryRun = false;
  const exclude: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--only-skill-md') onlySkillMd = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--note' || arg === '--exclude') {
      const value = args[index + 1];
      if (value === undefined) return undefined;
      if (arg === '--note') note = value;
      // As a path inside a skill is written: forward slashes, no slash at either end.
      else exclude.push(value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
      index += 1;
    } else if (arg.startsWith('--') || directory !== undefined) return undefined;
    else directory = arg;
  }
  return directory === undefined ? undefined : { directory, note, onlySkillMd, exclude, dryRun };
}

const options = readOptions(process.argv.slice(2));
if (options === undefined) {
  console.error(USAGE);
  process.exit(1);
}

let close: (() => Promise<void>) | undefined;
try {
  // pnpm runs the command in the package's directory; a relative path is meant from where it was typed.
  const named = resolve(process.env['INIT_CWD'] ?? process.cwd(), options.directory);
  const { skillMd, files, excluded } = await readSkillDirectory(named, { onlySkillMd: options.onlySkillMd, exclude: options.exclude });
  for (const entry of excluded) {
    console.log(`Left out ${entry.path} (${entry.files} file${entry.files === 1 ? '' : 's'}, ${entry.bytes} bytes): ${entry.reason}.`);
  }
  // Checked before the database is touched, so a refused package needs no connection at all.
  const skill = validatePackage({ skillMd, files });

  if (options.dryRun) {
    console.log(`Dry run of ${skill.name}. Nothing is stored.`);
    console.log(`  ${String(Buffer.byteLength(skillMd, 'utf8')).padStart(9)}  ${' '.repeat(64)}  SKILL.md`);
    for (const file of skill.files) console.log(`  ${String(file.bytes).padStart(9)}  ${file.sha256}  ${file.path}`);
    const largest = skill.files.reduce((most, file) => Math.max(most, file.bytes), Buffer.byteLength(skillMd, 'utf8'));
    console.log(`  supporting files  ${skill.files.length} of at most ${MAX_SKILL_FILES}`);
    console.log(`  largest file      ${largest} bytes of at most ${MAX_SKILL_FILE_BYTES} (${formatLimit(MAX_SKILL_FILE_BYTES)})`);
    console.log(`  total             ${skill.bytes} bytes of at most ${MAX_SKILL_BYTES} (${formatLimit(MAX_SKILL_BYTES)})`);
    console.log(`  content hash      ${skill.contentHash}`);
  } else {
    // Loaded only now: a dry run and a refused package read no environment file and open no connection.
    try {
      process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
    } catch {
      // The variables may already be in the environment.
    }
    const { loadAppConfig } = await import('../src/config/app-config.js');
    const { Database } = await import('../src/database/database.js');
    const { SkillsService } = await import('../src/skills/skills.service.js');
    const database = new Database(loadAppConfig());
    close = () => database.close();
    await database.migrate();
    const imported = await new SkillsService(database).importVersionAs(null, { skillMd, files, note: options.note });
    const stored = imported.skill.versions.find((candidate) => candidate.version === imported.version);
    console.log(`Imported ${imported.skill.name} version ${imported.version}.`);
    console.log(`  content hash  ${stored?.contentHash ?? 'unknown'}`);
    console.log(`  size          ${stored?.bytes ?? 0} bytes: SKILL.md and ${stored?.fileCount ?? 0} supporting files`);
    console.log(
      imported.skill.activeVersion === imported.version && imported.skill.enabled
        ? '  It is the active version.'
        : `  Not in use yet: activate version ${imported.version}${imported.skill.enabled ? '' : ' and enable the skill'} in the control center.`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The skill was not imported.');
  process.exitCode = 1;
} finally {
  await close?.();
}
