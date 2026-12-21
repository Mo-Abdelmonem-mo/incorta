import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../common/api-error.js';
import {
  ALLOWED_EXTENSIONS,
  formatLimit,
  hashPackage,
  importExclusion,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  parseSkillMd,
  type SkillFileInput,
  validatePackage,
} from './skill-package.js';

const SKILL_MD = '---\nname: page-design\ndescription: How to lay out a page.\n---\n# Page design\n\nUse a grid.\n';
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const file = (path: string, content = 'x'): SkillFileInput => ({ path, content });

/** The code and status of the refusal, or 'accepted' when nothing was thrown. */
function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return `${error.getStatus()} ${(error.getResponse() as { code: string }).code}`;
  }
  return 'accepted';
}
const withFiles = (...files: SkillFileInput[]): string => refusal(() => validatePackage({ skillMd: SKILL_MD, files }));

describe('SKILL.md', () => {
  it('reads the name, the description and the body, and ignores other keys', () => {
    expect(parseSkillMd(SKILL_MD)).toEqual({ name: 'page-design', description: 'How to lay out a page.', body: '# Page design\n\nUse a grid.\n' });
    const more = '---\nlicense: MIT\nname: "page-design"\nallowed-tools: Read, Grep\ndescription: \'Quoted: with a colon\'\nmetadata:\n  author: someone\n---\nBody';
    expect(parseSkillMd(more)).toEqual({ name: 'page-design', description: 'Quoted: with a colon', body: 'Body' });
  });

  it('reads a file with Windows line endings and leaves its body as it was', () => {
    expect(parseSkillMd('---\r\nname: a1\r\ndescription: d\r\n---\r\nline one\r\nline two\r\n')).toEqual({
      name: 'a1',
      description: 'd',
      body: 'line one\r\nline two\r\n',
    });
  });

  it.each([
    ['no front matter', '# Page design\n'],
    ['front matter that does not start the file', '\n---\nname: a\ndescription: d\n---\nBody'],
    ['front matter that is never closed', '---\nname: a\ndescription: d\nBody'],
    ['no name', '---\ndescription: d\n---\nBody'],
    ['no description', '---\nname: a\n---\nBody'],
    ['an empty description', '---\nname: a\ndescription: ""\n---\nBody'],
    ['an uppercase name', '---\nname: Page\ndescription: d\n---\nBody'],
    ['a name with a space', '---\nname: page design\ndescription: d\n---\nBody'],
    ['a name with a slash', '---\nname: ../page\ndescription: d\n---\nBody'],
    ['a name with a doubled hyphen', '---\nname: page--design\ndescription: d\n---\nBody'],
    ['a name of 65 characters', `---\nname: ${'a'.repeat(65)}\ndescription: d\n---\nBody`],
    ['a description of 1025 characters', `---\nname: a\ndescription: ${'d'.repeat(1025)}\n---\nBody`],
    ['a description as a YAML block', '---\nname: a\ndescription: >\n  folded\n---\nBody'],
    ['a description continued on the next line', '---\nname: a\ndescription: first\n  second\n---\nBody'],
    ['a name given twice', '---\nname: a\nname: b\ndescription: d\n---\nBody'],
    ['an indented name', '---\n  name: a\ndescription: d\n---\nBody'],
    ['no body', '---\nname: a\ndescription: d\n---\n'],
    ['a body of blank lines', '---\nname: a\ndescription: d\n---\n\n   \n'],
  ])('refuses %s', (_case, text) => {
    expect(refusal(() => parseSkillMd(text))).toBe('422 skill_md_invalid');
    expect(refusal(() => validatePackage({ skillMd: text, files: [] }))).toBe('422 skill_md_invalid');
  });

  it('accepts the longest name and description', () => {
    const text = `---\nname: ${'a'.repeat(64)}\ndescription: ${'d'.repeat(1024)}\n---\nBody`;
    expect(parseSkillMd(text).description).toHaveLength(1024);
  });
});

describe('a skill package', () => {
  it('is returned with files sorted, hashed and measured', () => {
    const skill = validatePackage({ skillMd: SKILL_MD, files: [file('scripts/search.py', 'print(1)\n'), file('data/colours.csv', 'näme\n')] });
    expect(skill).toMatchObject({ name: 'page-design', description: 'How to lay out a page.', content: '# Page design\n\nUse a grid.\n' });
    expect(skill.files).toEqual([
      { path: 'data/colours.csv', content: 'näme\n', sha256: sha256('näme\n'), bytes: 6 },
      { path: 'scripts/search.py', content: 'print(1)\n', sha256: sha256('print(1)\n'), bytes: 9 },
    ]);
    expect(skill.bytes).toBe(Buffer.byteLength(SKILL_MD) + 6 + 9);
    expect(skill.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts every allowed kind of file, whatever the case of its extension, and no files at all', () => {
    expect(withFiles(...ALLOWED_EXTENSIONS.map((extension, index) => file(`dir/file-${index}${extension}`)))).toBe('accepted');
    expect(withFiles(file('README.MD'), file('a/b/c/d/e/six-deep.Json'))).toBe('accepted');
    expect(withFiles()).toBe('accepted');
  });

  it.each([
    ['an empty path', ''],
    ['a path that climbs out', '../x.md'],
    ['a path that climbs out and back', 'a/../b.md'],
    ['a path that ends by climbing', 'a/..'],
    ['a path with a current-directory segment', './a.md'],
    ['a path with one in the middle', 'a/./b.md'],
    ['an absolute path', '/etc/passwd.txt'],
    ['a backslash', 'a\\b.md'],
    ['a backslash that climbs out', '..\\x.md'],
    ['a drive letter', 'C:/x.md'],
    ['a drive-relative path', 'c:x.md'],
    ['a hidden file', '.env.txt'],
    ['a hidden directory', 'a/.git/config.txt'],
    ['an empty segment', 'a//b.md'],
    ['a trailing slash', 'a/b.md/'],
    ['a NUL', 'a\u0000.md'],
    ['a line break', 'a\nb.md'],
    ['a tab', 'a\tb.md'],
    ['a right-to-left override', 'a\u202Edm.txt'],
    ['the replacement character', 'a\uFFFD.md'],
    ['more than 200 characters', `${'a'.repeat(198)}.md`],
    ['more than 6 levels', 'a/b/c/d/e/f/g.md'],
    ['a segment padded with a space', 'a /b.md'],
    ['SKILL.md at the root', 'SKILL.md'],
    ['SKILL.md at the root in another case', 'skill.MD'],
  ])('refuses %s as a path', (_case, path) => {
    expect(withFiles(file(path))).toBe('422 skill_path_invalid');
  });

  it('allows a file named SKILL.md below the root', () => {
    expect(withFiles(file('examples/SKILL.md'))).toBe('accepted');
  });

  it.each(['run.exe', 'image.png', 'archive.zip', 'archive.tar.gz', 'Makefile', 'lib.so', 'notes.md.bak', 'page.htm', 'tool.ps1', 'dir.md/readme'])(
    'refuses %s for its type',
    (path) => {
      expect(withFiles(file(path))).toBe('422 skill_file_type');
    },
  );

  it('refuses two paths that differ only in case, or in how an accent is encoded', () => {
    expect(withFiles(file('docs/Guide.md'), file('docs/guide.md'))).toBe('422 skill_duplicate_path');
    expect(withFiles(file('a.md'), file('a.md'))).toBe('422 skill_duplicate_path');
    expect(withFiles(file('caf\u00e9.md'), file('cafe\u0301.md'))).toBe('422 skill_duplicate_path');
  });

  it('refuses content that is not text', () => {
    expect(withFiles(file('a.md', 'before\u0000after'))).toBe('422 skill_not_text');
    expect(withFiles(file('a.md', 'PNG\uFFFD\uFFFD'))).toBe('422 skill_not_text');
    expect(withFiles(file('a.md', 'half \uD83D pair'))).toBe('422 skill_not_text');
    expect(refusal(() => validatePackage({ skillMd: `${SKILL_MD}\u0000`, files: [] }))).toBe('422 skill_not_text');
    expect(refusal(() => validatePackage({ skillMd: `${SKILL_MD}\uFFFD`, files: [] }))).toBe('422 skill_not_text');
    // A whole pair is ordinary text.
    expect(withFiles(file('a.md', 'whole \uD83D\uDE00 pair'))).toBe('accepted');
  });

  it('refuses more files than the limit and accepts exactly the limit', () => {
    const files = (count: number): SkillFileInput[] => Array.from({ length: count }, (_, index) => file(`f${index}.md`));
    expect(withFiles(...files(MAX_SKILL_FILES))).toBe('accepted');
    expect(withFiles(...files(MAX_SKILL_FILES + 1))).toBe('422 skill_too_many_files');
  });

  it('refuses a file over the per-file limit, counted in bytes and not in characters', () => {
    expect(withFiles(file('a.md', 'a'.repeat(MAX_SKILL_FILE_BYTES)))).toBe('accepted');
    expect(withFiles(file('a.md', 'a'.repeat(MAX_SKILL_FILE_BYTES + 1)))).toBe('422 skill_too_large');
    // Two bytes each: half as many characters already fill the limit.
    expect(withFiles(file('a.md', 'é'.repeat(MAX_SKILL_FILE_BYTES / 2)))).toBe('accepted');
    expect(withFiles(file('a.md', 'é'.repeat(MAX_SKILL_FILE_BYTES / 2 + 1)))).toBe('422 skill_too_large');
    expect(refusal(() => validatePackage({ skillMd: SKILL_MD + 'a'.repeat(MAX_SKILL_FILE_BYTES), files: [] }))).toBe('422 skill_too_large');
  });

  it('refuses a package over the total limit, SKILL.md included', () => {
    const full = 'a'.repeat(MAX_SKILL_FILE_BYTES);
    const three = [file('a.md', full), file('b.md', full), file('c.md', full)];
    const rest = MAX_SKILL_BYTES - 3 * MAX_SKILL_FILE_BYTES - Buffer.byteLength(SKILL_MD);
    expect(withFiles(...three, file('d.md', 'a'.repeat(rest)))).toBe('accepted');
    expect(withFiles(...three, file('d.md', 'a'.repeat(rest + 1)))).toBe('422 skill_too_large');
  });

  it('checks a hash the uploader sent against what arrived', () => {
    const content = 'print("hello")\n';
    expect(withFiles({ path: 'a.py', content, sha256: sha256(content) })).toBe('accepted');
    expect(withFiles({ path: 'a.py', content, sha256: sha256(`${content} `) })).toBe('422 skill_hash_mismatch');
    expect(withFiles({ path: 'a.py', content, sha256: sha256(content).toUpperCase() })).toBe('422 skill_hash_mismatch');
    expect(withFiles({ path: 'a.py', content, sha256: 'not a hash' })).toBe('422 skill_hash_mismatch');
    expect(withFiles({ path: 'a.py', content, sha256: undefined })).toBe('accepted');
  });

  it('names no path it refused in the message', () => {
    try {
      validatePackage({ skillMd: SKILL_MD, files: [file('ok.md'), file('../../secret-place/x.md')] });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('file 2');
      expect((error as Error).message).not.toContain('secret-place');
    }
  });
});

describe('the content hash', () => {
  const files = [file('b.md', 'two'), file('a.md', 'one')];
  const base = validatePackage({ skillMd: SKILL_MD, files });

  it('is the same for the same package, in whatever order the files were sent', () => {
    expect(validatePackage({ skillMd: SKILL_MD, files }).contentHash).toBe(base.contentHash);
    expect(validatePackage({ skillMd: SKILL_MD, files: [...files].reverse() }).contentHash).toBe(base.contentHash);
  });

  it('can be computed again from what is stored', () => {
    const stored = { name: base.name, description: base.description, body: base.content, files: base.files.map(({ path, content }) => ({ path, content })) };
    expect(hashPackage(stored)).toBe(base.contentHash);
    // A stored file whose content was altered no longer has the hash, whatever hash is stored beside it.
    expect(hashPackage({ ...stored, files: [{ path: 'a.md', content: 'onE' }, { path: 'b.md', content: 'two' }] })).not.toBe(base.contentHash);
  });

  it('follows the documented recipe', () => {
    const lines = ['skill-package-v1', 'page-design', 'How to lay out a page.', sha256('# Page design\n\nUse a grid.\n'), 'a.md', sha256('one'), 'b.md', sha256('two')];
    expect(base.contentHash).toBe(sha256(lines.join('\n')));
  });

  it.each([
    ['one byte of a file', SKILL_MD, [file('b.md', 'twp'), file('a.md', 'one')]],
    ['a trailing newline in a file', SKILL_MD, [file('b.md', 'two\n'), file('a.md', 'one')]],
    ['a file\'s name', SKILL_MD, [file('b.md', 'two'), file('c.md', 'one')]],
    ['which file has which content', SKILL_MD, [file('b.md', 'one'), file('a.md', 'two')]],
    ['a file fewer', SKILL_MD, [file('a.md', 'one')]],
    ['one byte of the body', SKILL_MD.replace('grid.', 'grid!'), files],
    ['the description', SKILL_MD.replace('a page', 'a form'), files],
    ['the name', SKILL_MD.replace('page-design', 'page-designs'), files],
  ])('changes with %s', (_case, skillMd, changed) => {
    expect(validatePackage({ skillMd, files: changed }).contentHash).not.toBe(base.contentHash);
  });

  it('cannot be reproduced by moving a file into the body', () => {
    const body = `# Page design\n\nUse a grid.\n\na.md\n${sha256('one')}\nb.md\n${sha256('two')}`;
    expect(hashPackage({ name: base.name, description: base.description, body, files: [] })).not.toBe(base.contentHash);
  });
});

describe('the limits', () => {
  it('hold the largest approved package and little more', () => {
    // 44 supporting files, the largest 823,933 bytes, 3,320,277 bytes in all.
    expect([MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES, MAX_SKILL_BYTES]).toEqual([64, 1_048_576, 4_194_304]);
  });

  it('are named in every refusal as they are, not as they once were', () => {
    const message = (work: () => unknown): string => {
      try {
        work();
      } catch (error) {
        return (error as Error).message;
      }
      return 'accepted';
    };
    const full = 'a'.repeat(MAX_SKILL_FILE_BYTES);
    expect(message(() => validatePackage({ skillMd: SKILL_MD + full, files: [] }))).toBe('SKILL.md is larger than 1 MiB.');
    expect(message(() => validatePackage({ skillMd: SKILL_MD, files: [file('data/a.csv', `${full}a`)] }))).toBe('data/a.csv is larger than 1 MiB.');
    expect(message(() => validatePackage({ skillMd: SKILL_MD, files: ['a', 'b', 'c', 'd'].map((name) => file(`${name}.md`, full)) }))).toBe('The skill is larger than 4 MiB in total.');
    expect(message(() => validatePackage({ skillMd: SKILL_MD, files: Array.from({ length: 65 }, (_, index) => file(`f${index}.md`)) }))).toBe('A skill may have at most 64 supporting files.');
  });

  it('are written in binary units', () => {
    expect([formatLimit(262_144), formatLimit(1_048_576), formatLimit(4_194_304), formatLimit(1_572_864)]).toEqual(['256 KiB', '1 MiB', '4 MiB', '1.5 MiB']);
  });

  it('still refuse compiled and binary kinds of file', () => {
    for (const path of ['scripts/__pycache__/core.cpython-313.pyc', 'core.pyc', 'core.pyo', 'lib.so', 'lib.dll', 'a.whl', 'font.woff2', 'data.sqlite', 'a.tar', 'a.bin']) {
      expect(withFiles(file(path))).toBe('422 skill_file_type');
    }
  });
});

describe('what an import of a folder leaves out', () => {
  it.each([
    ['scripts/__pycache__/core.cpython-313.pyc', 'inside __pycache__'],
    ['__pycache__/notes.md', 'inside __pycache__'],
    ['scripts/core.pyc', 'compiled Python file'],
    ['scripts/CORE.PYO', 'compiled Python file'],
    ['scripts/tests/test_core.py', 'tests and fixtures'],
    ['scripts/tests/fixtures/catalogs/google-api.json', 'tests and fixtures'],
    ['fixtures/a.json', 'tests and fixtures'],
    ['Test/a.md', 'tests and fixtures'],
    ['src/__tests__/a.ts', 'tests and fixtures'],
    ['.env', 'hidden file or folder'],
    ['.git/config', 'hidden file or folder'],
    ['data/.cache/a.csv', 'hidden file or folder'],
  ])('leaves out %s', (path, reason) => {
    expect(importExclusion(path)).toBe(reason);
  });

  it.each(['data/colors.csv', 'scripts/search.py', 'scripts/validate_data.py', 'data/tests.csv', 'test.md', 'fixtures.json', 'data/stacks/react.csv', 'docs/testing/guide.md', 'pycache/a.md'])(
    'keeps %s',
    (path) => {
      expect(importExclusion(path)).toBeUndefined();
    },
  );
});
