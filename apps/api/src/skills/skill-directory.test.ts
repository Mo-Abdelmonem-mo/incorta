import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSkillDirectory } from './skill-directory.js';
import { MAX_SKILL_FILE_BYTES, validatePackage } from './skill-package.js';

const SKILL_MD = '---\nname: page-design\ndescription: How to lay out a page.\n---\n# Page design\n';
const ALL = { onlySkillMd: false, exclude: [] };

describe('reading a skill from a directory', () => {
  let base: string;
  let made = 0;

  /** A new directory holding these files; a Buffer is written as it is. */
  const directory = async (files: Record<string, string | Buffer>): Promise<string> => {
    made += 1;
    const root = join(base, `skill-${made}`);
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    return root;
  };
  const refusal = (work: Promise<unknown>): Promise<string> => work.then(() => 'read', (error: unknown) => (error as Error).message);

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'skill-directory-'));
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('reads SKILL.md and the supporting files in a fixed order, with forward slashes', async () => {
    const root = await directory({ 'SKILL.md': SKILL_MD, 'scripts/search.py': 'print(1)\n', 'data/stacks/react.csv': 'a,b\n', 'data/colors.csv': 'näme\n' });
    const read = await readSkillDirectory(root, ALL);
    expect(read.skillMd).toBe(SKILL_MD);
    expect(read.files).toEqual([
      { path: 'data/colors.csv', content: 'näme\n' },
      { path: 'data/stacks/react.csv', content: 'a,b\n' },
      { path: 'scripts/search.py', content: 'print(1)\n' },
    ]);
    expect(read.excluded).toEqual([]);
    expect(validatePackage(read).files).toHaveLength(3);
  });

  it('leaves out caches, compiled files, tests with their fixtures and hidden entries, and says what and how large, without reading them', async () => {
    const root = await directory({
      'SKILL.md': SKILL_MD,
      'scripts/search.py': 'print(1)\n',
      // Bytes that are not text: reading any of these would stop the import.
      'scripts/__pycache__/search.cpython-313.pyc': Buffer.from([0xff, 0xfe, 0x00, 0x01]),
      'scripts/stray.pyc': Buffer.from([0xff, 0x00]),
      'scripts/tests/test_core.py': 'assert True\n',
      'scripts/tests/fixtures/cases.json': '{}\n',
      'scripts/tests/fixtures/image.bin': Buffer.from([0xff, 0xff, 0xff]),
      '.env': 'canary-not-a-secret\n',
      '.git/config': 'x\n',
      'data/tests.csv': 'kept\n',
    });
    const read = await readSkillDirectory(root, ALL);
    expect(read.files.map((file) => file.path)).toEqual(['data/tests.csv', 'scripts/search.py']);
    expect(read.excluded).toEqual([
      { path: '.env', files: 1, bytes: 20, reason: 'hidden file or folder' },
      { path: '.git/', files: 1, bytes: 2, reason: 'hidden file or folder' },
      { path: 'scripts/__pycache__/', files: 1, bytes: 4, reason: 'inside __pycache__' },
      { path: 'scripts/stray.pyc', files: 1, bytes: 2, reason: 'compiled Python file' },
      { path: 'scripts/tests/', files: 3, bytes: 12 + 3 + 3, reason: 'tests and fixtures' },
    ]);
    expect(JSON.stringify(read)).not.toContain('canary-not-a-secret');
  });

  it('leaves out what --exclude names, a file or a whole directory, and refuses a name that matches nothing', async () => {
    const root = await directory({ 'SKILL.md': SKILL_MD, 'scripts/search.py': 'a\n', 'scripts/validate.py': 'bb\n', 'data/big.json': '{}\n', 'data/extra/a.csv': 'a\n', 'data/extra/b.csv': 'b\n' });
    const read = await readSkillDirectory(root, { onlySkillMd: false, exclude: ['scripts/validate.py', 'data/extra'] });
    expect(read.files.map((file) => file.path)).toEqual(['data/big.json', 'scripts/search.py']);
    expect(read.excluded).toEqual([
      { path: 'data/extra/', files: 2, bytes: 4, reason: 'left out by --exclude' },
      { path: 'scripts/validate.py', files: 1, bytes: 3, reason: 'left out by --exclude' },
    ]);
    expect(await refusal(readSkillDirectory(root, { onlySkillMd: false, exclude: ['scripts/valdate.py'] }))).toContain('Nothing in the directory is named scripts/valdate.py');
  });

  it('takes SKILL.md alone when asked to, whatever else is there', async () => {
    const root = await directory({ 'SKILL.md': SKILL_MD, 'data/not-text.csv': Buffer.from([0xff, 0xfe]), 'logo.png': Buffer.from([0x89]) });
    expect(await readSkillDirectory(root, { onlySkillMd: true, exclude: [] })).toEqual({ skillMd: SKILL_MD, files: [], excluded: [] });
  });

  it('stops at a file that is not UTF-8, one that is too large, and a directory without SKILL.md', async () => {
    expect(await refusal(readSkillDirectory(await directory({ 'SKILL.md': SKILL_MD, 'data/a.csv': Buffer.from([0x61, 0xff, 0x62]) }), ALL))).toContain('data/a.csv is not UTF-8 text');
    expect(await refusal(readSkillDirectory(await directory({ 'SKILL.md': SKILL_MD, 'data/a.csv': 'a'.repeat(MAX_SKILL_FILE_BYTES + 1) }), ALL))).toContain('data/a.csv is larger than 1 MiB');
    expect(await refusal(readSkillDirectory(await directory({ 'README.md': 'x' }), ALL))).not.toBe('read');
    expect(await refusal(readSkillDirectory(join(base, 'no-such-directory'), ALL))).not.toBe('read');
  });

  it('hands a compiled file that was not left out to the package check, which refuses it', async () => {
    const root = await directory({ 'SKILL.md': SKILL_MD, 'lib/tool.so': 'text that claims to be a library\n' });
    const read = await readSkillDirectory(root, ALL);
    expect(() => validatePackage(read)).toThrow('not a kind of file');
  });

  it('never follows a symbolic link', async (context) => {
    const root = await directory({ 'SKILL.md': SKILL_MD, 'data/a.csv': 'a\n' });
    const outside = await directory({ 'secret.md': 'canary-outside\n' });
    try {
      await symlink(join(outside, 'secret.md'), join(root, 'data', 'link.md'), 'file');
    } catch {
      // Creating a link needs a privilege this host does not give.
      context.skip();
      return;
    }
    expect(await refusal(readSkillDirectory(root, ALL))).toContain('data/link.md is a symbolic link');
  });
});
