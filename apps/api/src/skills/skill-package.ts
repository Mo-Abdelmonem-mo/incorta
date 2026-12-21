import { createHash } from 'node:crypto';
import { ApiError } from '../common/api-error.js';

/**
 * What a skill may consist of, checked before anything is stored.
 *
 * The import format is plain text: a SKILL.md and supporting files, each a path and its content
 * as a string. Links, archives, device files and executable bits cannot be expressed in it at
 * all, so none of them can arrive here. Nothing in a package is ever run or written to disk by
 * the API; the agent adapter later materializes the files as regular files inside the sandbox.
 */

// Sized for a skill that brings its own reference data and the scripts that search it: the
// largest approved package has 44 supporting files, one of them about 0.8 MiB, and is about
// 3.2 MiB in all. The limits leave a little room above that and no more, because a version is
// read from the database and written into a sandbox as a whole.
export const MAX_SKILL_FILES = 64;
/** One file, SKILL.md included: 1 MiB. */
export const MAX_SKILL_FILE_BYTES = 1_048_576;
/** SKILL.md and every file together, as UTF-8 bytes: 4 MiB. */
export const MAX_SKILL_BYTES = 4_194_304;
/** Text only. Compiled and binary kinds (.pyc, images, archives) are never accepted. */
export const ALLOWED_EXTENSIONS: ReadonlyArray<string> = [
  '.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.toml', '.py', '.sh', '.js', '.mjs', '.ts', '.html', '.css',
];

const MAX_PATH_LENGTH = 200;
const MAX_PATH_DEPTH = 6;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
/** Words the control center's own routes use in the place of a skill's name. */
const RESERVED_NAMES: ReadonlyArray<string> = ['categories', 'import', 'resolve'];
const MAX_DESCRIPTION_LENGTH = 1024;
const SHA256 = /^[0-9a-f]{64}$/;
/** Control and invisible formatting characters, and the two Unicode line separators. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
/** With the `u` flag a valid pair is one code point, so this finds only halves on their own. */
const LONE_SURROGATE = /\p{Cs}/u;

export interface SkillFileInput {
  path: string;
  content: string;
  /** What the uploader computed. When given it must match what arrived. */
  sha256?: string | undefined;
}

export interface SkillPackageInput {
  skillMd: string;
  files: ReadonlyArray<SkillFileInput>;
}

export interface SkillFile {
  path: string;
  content: string;
  /** SHA-256 of the content's UTF-8 bytes, lowercase hex. */
  sha256: string;
  bytes: number;
}

export interface SkillPackage {
  name: string;
  description: string;
  /** The body of SKILL.md, without its front matter. */
  content: string;
  /** Sorted by path. */
  files: SkillFile[];
  contentHash: string;
  /** SKILL.md as it was sent, plus every file. */
  bytes: number;
}

export interface SkillMd {
  name: string;
  description: string;
  body: string;
}

/** A limit in the words of a message: "256 KiB", "1 MiB", "1.5 MiB". */
export function formatLimit(bytes: number): string {
  const unit = bytes >= 1_048_576 ? { size: 1_048_576, name: 'MiB' } : { size: 1024, name: 'KiB' };
  return `${Number((bytes / unit.size).toFixed(1))} ${unit.name}`;
}

/** Directories whose contents belong to a package's own development, not to what an agent is given. */
const TEST_DIRECTORIES: ReadonlyArray<string> = ['test', 'tests', '__tests__', 'fixtures'];

/**
 * Why a file found in a skill's folder is left out of an import, or undefined when it is part
 * of the skill. The host command and the control center both leave these out before anything
 * is checked, so the same folder gives the same version whichever way it is imported. It is a
 * convenience for importing a folder as it lies on disk, not a check: `validatePackage` still
 * refuses whatever it is sent that a skill may not contain.
 */
export function importExclusion(path: string): string | undefined {
  const segments = path.split('/');
  const directories = segments.slice(0, -1);
  const name = (segments[segments.length - 1] ?? '').toLowerCase();
  if (segments.some((segment) => segment.startsWith('.'))) return 'hidden file or folder';
  if (directories.includes('__pycache__')) return 'inside __pycache__';
  if (name.endsWith('.pyc') || name.endsWith('.pyo')) return 'compiled Python file';
  if (directories.some((directory) => TEST_DIRECTORIES.includes(directory.toLowerCase()))) return 'tests and fixtures';
  return undefined;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');
function refuse(code: string, message: string): never {
  throw new ApiError(422, code, message);
}

/**
 * True for text that can be stored and handed back unchanged. A NUL cannot be stored, a
 * replacement character means the uploader decoded something that was not text, and half a
 * surrogate pair has no UTF-8 form, so its hash could never be reproduced.
 */
function isText(content: string): boolean {
  return !content.includes('\u0000') && !content.includes('\uFFFD') && !LONE_SURROGATE.test(content);
}

function unquote(value: string): string {
  const quote = value[0];
  if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) return value.slice(1, -1).trim();
  return value;
}

/**
 * Reads SKILL.md: front matter between two `---` lines at the very start, then the body.
 * Only `name` and `description` are read, each a value on its own line, optionally in quotes.
 * This is not a YAML parser on purpose: other keys are ignored, and a value that needs YAML to
 * be understood (a block, a continuation line) is refused instead of guessed at.
 */
export function parseSkillMd(text: string): SkillMd {
  function invalid(message: string): never {
    return refuse('skill_md_invalid', message);
  }
  const lines = text.split('\n');
  const line = (index: number): string => (lines[index] ?? '').replace(/\r$/, '');
  if (line(0).trimEnd() !== '---') invalid('SKILL.md must start with front matter between two --- lines.');
  let end = -1;
  for (let index = 1; index < lines.length && end === -1; index += 1) {
    if (line(index).trimEnd() === '---') end = index;
  }
  if (end === -1) invalid('The front matter of SKILL.md is not closed by a --- line.');

  const values = new Map<string, string>();
  for (let index = 1; index < end; index += 1) {
    const match = /^(name|description):(.*)$/.exec(line(index));
    if (match === null) continue;
    const key = match[1] ?? '';
    if (values.has(key)) invalid(`SKILL.md gives ${key} more than once.`);
    const value = (match[2] ?? '').trim();
    // A value that continues on indented lines would be cut short here without anyone noticing.
    const continued = index + 1 < end && /^\s+\S/.test(line(index + 1));
    if (/^[>|][+-]?$/.test(value) || continued) {
      invalid(`The ${key} in SKILL.md must be written on one line.`);
    }
    values.set(key, unquote(value));
  }

  const name = values.get('name') ?? '';
  const description = values.get('description') ?? '';
  if (RESERVED_NAMES.includes(name)) invalid(`A skill cannot be named ${name}.`);
  if (name.length > MAX_NAME_LENGTH || !NAME.test(name)) {
    invalid('SKILL.md needs a name of lowercase letters, digits and single hyphens, at most 64 characters.');
  }
  if (description.length === 0 || description.length > MAX_DESCRIPTION_LENGTH || UNPRINTABLE.test(description)) {
    invalid('SKILL.md needs a description of 1 to 1024 characters.');
  }
  const body = lines.slice(end + 1).join('\n');
  if (body.trim() === '') invalid('SKILL.md has no instructions after its front matter.');
  return { name, description, body };
}

/** Why a path is refused, or undefined when it may be used. Never echoes the path. */
function pathProblem(path: string): string | undefined {
  if (path === '') return 'is empty';
  if (path.length > MAX_PATH_LENGTH) return 'is longer than 200 characters';
  if (UNPRINTABLE.test(path) || LONE_SURROGATE.test(path) || path.includes('\uFFFD')) return 'contains characters that cannot be shown';
  if (path.includes('\\')) return 'contains a backslash';
  // Also covers drive letters and alternate data streams, on any host.
  if (path.includes(':')) return 'contains a colon';
  if (path.startsWith('/')) return 'is absolute';
  const segments = path.split('/');
  if (segments.length > MAX_PATH_DEPTH) return 'is nested more than 6 levels deep';
  for (const segment of segments) {
    if (segment === '') return 'has an empty segment';
    // Covers `.` and `..` as well as hidden files.
    if (segment.startsWith('.')) return 'has a segment that starts with a dot';
    if (segment !== segment.trim()) return 'has a segment that starts or ends with a space';
  }
  if (path.toLowerCase() === 'skill.md') return 'is the reserved name SKILL.md';
  return undefined;
}

function hasAllowedExtension(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && ALLOWED_EXTENSIONS.includes(name.slice(dot).toLowerCase());
}

/** Paths in code-unit order: the same on every host, whatever its locale. */
const byPath = (left: { path: string }, right: { path: string }): number => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

/**
 * The identity of a skill version: SHA-256, lowercase hex, over the UTF-8 bytes of these lines
 * joined with a single `\n` (no trailing newline):
 *
 *   skill-package-v1
 *   <name>
 *   <description>
 *   <sha256 of the body>
 *   <path of file 1>          files in code-unit order of their paths
 *   <sha256 of file 1>
 *   <path of file 2>
 *   ...
 *
 * The body and every file enter as the SHA-256 of their own UTF-8 bytes, computed here from
 * the content and never taken from a stored value, so one changed byte anywhere changes the
 * result. Hashing the body first also keeps a body from being read as file lines: no other
 * line can contain a line break.
 */
export function hashPackage(input: {
  name: string;
  description: string;
  body: string;
  files: ReadonlyArray<{ path: string; content: string }>;
}): string {
  const lines = ['skill-package-v1', input.name, input.description, sha256(input.body)];
  for (const file of [...input.files].sort(byPath)) lines.push(file.path, sha256(file.content));
  return sha256(lines.join('\n'));
}

/** Checks a whole package and returns it in the form that is stored. Throws `ApiError` 422 with a code per rule. */
export function validatePackage(input: SkillPackageInput): SkillPackage {
  if (!isText(input.skillMd)) refuse('skill_not_text', 'SKILL.md is not plain text.');
  let bytes = byteLength(input.skillMd);
  if (bytes > MAX_SKILL_FILE_BYTES) refuse('skill_too_large', `SKILL.md is larger than ${formatLimit(MAX_SKILL_FILE_BYTES)}.`);
  const { name, description, body } = parseSkillMd(input.skillMd);
  if (input.files.length > MAX_SKILL_FILES) refuse('skill_too_many_files', `A skill may have at most ${MAX_SKILL_FILES} supporting files.`);

  const seen = new Set<string>();
  const files: SkillFile[] = [];
  for (const [index, file] of input.files.entries()) {
    const problem = pathProblem(file.path);
    if (problem !== undefined) refuse('skill_path_invalid', `The path of file ${index + 1} ${problem}.`);
    // Two names that differ only in case, or in how an accent is encoded, are one file on some systems.
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key)) refuse('skill_duplicate_path', `${file.path} is in the package more than once.`);
    seen.add(key);
    if (!hasAllowedExtension(file.path)) refuse('skill_file_type', `${file.path} is not a kind of file a skill may contain.`);
    if (!isText(file.content)) refuse('skill_not_text', `${file.path} is not plain text.`);
    const size = byteLength(file.content);
    if (size > MAX_SKILL_FILE_BYTES) refuse('skill_too_large', `${file.path} is larger than ${formatLimit(MAX_SKILL_FILE_BYTES)}.`);
    bytes += size;
    const hash = sha256(file.content);
    if (file.sha256 !== undefined && (!SHA256.test(file.sha256) || file.sha256 !== hash)) {
      refuse('skill_hash_mismatch', `${file.path} does not have the SHA-256 that was sent with it.`);
    }
    files.push({ path: file.path, content: file.content, sha256: hash, bytes: size });
  }
  if (bytes > MAX_SKILL_BYTES) refuse('skill_too_large', `The skill is larger than ${formatLimit(MAX_SKILL_BYTES)} in total.`);

  files.sort(byPath);
  return { name, description, content: body, files, contentHash: hashPackage({ name, description, body, files }), bytes };
}
