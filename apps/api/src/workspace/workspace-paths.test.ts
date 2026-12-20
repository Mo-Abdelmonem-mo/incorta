import { describe, expect, it } from 'vitest';
import { safeFileName } from './attachments.service.js';
import { rasterImageType, workspacePath } from './workspace.service.js';

describe('workspacePath', () => {
  it('resolves a requested path inside the workspace', () => {
    expect(workspacePath('')).toBe('/workspace');
    expect(workspacePath('src/app.ts')).toBe('/workspace/src/app.ts');
    expect(workspacePath('/src/../README.md')).toBe('/workspace/README.md');
    // An absolute-looking path is read as relative to the workspace, never to the sandbox root.
    expect(workspacePath('/etc/passwd')).toBe('/workspace/etc/passwd');
  });

  it.each(['..', '../etc/passwd', 'src/../../etc/passwd', '../workspace-other/x', 'a\0b', 'x'.repeat(1025)])(
    'refuses %j',
    (path) => {
      expect(() => workspacePath(path)).toThrow(/^That path is (not valid|outside the workspace)\.$/);
    },
  );
});

describe('rasterImageType', () => {
  const bytes = (...values: number[]): Uint8Array => Uint8Array.from([...values, 0, 0, 0, 0, 0, 0, 0, 0]);

  it('recognises raster images by their first bytes', () => {
    expect(rasterImageType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(rasterImageType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(rasterImageType(new TextEncoder().encode('GIF89a-rest-of-file'))).toBe('image/gif');
    expect(rasterImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
  });

  it('does not treat markup or an empty file as an image', () => {
    expect(rasterImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'))).toBeUndefined();
    expect(rasterImageType(new TextEncoder().encode('<!doctype html>'))).toBeUndefined();
    expect(rasterImageType(new Uint8Array())).toBeUndefined();
  });
});

describe('safeFileName', () => {
  it.each([
    ['notes.txt', 'notes.txt'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Windows\\cmd.exe', 'cmd.exe'],
    ['.bashrc', 'bashrc'],
    ['-rf', 'rf'],
    ['a\r\nb.txt', 'a__b.txt'],
    ['', 'file'],
    ['...', 'file'],
  ])('turns %j into %j', (name, expected) => {
    expect(safeFileName(name)).toBe(expected);
  });

  it('keeps names short', () => {
    expect(safeFileName('x'.repeat(500))).toHaveLength(100);
  });
});
