import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { type ArchiveLimits, inspectArchive, WorkspaceArchiveError } from './workspace-archive.js';

const LIMITS: ArchiveLimits = { maxArchiveBytes: 1_000_000, maxUnpackedBytes: 1_000_000, maxEntries: 100 };

interface Member {
  name: string;
  /** Tar type flag: 0 file, 5 directory, 2 symbolic link, 1 hard link, others as given. */
  type?: string;
  content?: string | Buffer;
  link?: string;
  /** Written into the size field as is, whatever the content. */
  size?: number;
  prefix?: string;
}

function header(member: Member, length: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(member.name, 0, 100, 'utf8');
  block.write('0000644\0', 100);
  block.write('0001750\0', 108);
  block.write('0001750\0', 116);
  block.write(`${(member.size ?? length).toString(8).padStart(11, '0')}\0`, 124);
  block.write('00000000000\0', 136);
  block.write(member.type ?? '0', 156);
  if (member.link !== undefined) block.write(member.link, 157, 100, 'utf8');
  block.write('ustar  \0', 257);
  if (member.prefix !== undefined) block.write(member.prefix, 345, 155, 'utf8');
  block.write('        ', 148);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** A tar stream as GNU tar would write it, long names included, without going through tar. */
function tar(members: Member[]): Buffer {
  const blocks: Buffer[] = [];
  const add = (member: Member): void => {
    const body = Buffer.from(member.content ?? '');
    blocks.push(header(member, body.byteLength), body, Buffer.alloc((512 - (body.byteLength % 512)) % 512));
  };
  for (const member of members) {
    if (Buffer.byteLength(member.name) > 100) {
      add({ name: '././@LongLink', type: 'L', content: `${member.name}\0` });
      add({ ...member, name: member.name.slice(0, 100) });
    } else if (member.link !== undefined && Buffer.byteLength(member.link) > 100) {
      add({ name: '././@LongLink', type: 'K', content: `${member.link}\0` });
      add({ ...member, link: member.link.slice(0, 100) });
    } else add(member);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const archive = (members: Member[]): Buffer => gzipSync(tar(members));
const problem = (bytes: Uint8Array, limits = LIMITS): string => {
  try {
    inspectArchive(bytes, limits);
  } catch (error) {
    if (error instanceof WorkspaceArchiveError) return error.problem;
    throw error;
  }
  return 'accepted';
};

describe('checking a workspace archive without unpacking it', () => {
  it('counts what a plain workspace holds and names its bytes by hash', () => {
    const bytes = archive([
      { name: './', type: '5' },
      { name: './src/', type: '5' },
      { name: './src/index.ts', content: 'export {};\n' },
      { name: './README.md', content: 'hello' },
      { name: './latest', type: '2', link: 'src/index.ts' },
      { name: './copy.ts', type: '1', link: './src/index.ts' },
      { name: `./${'deep/'.repeat(30)}file.txt`, content: 'x' },
    ]);
    expect(inspectArchive(bytes, LIMITS)).toEqual({ entries: 6, bytes: 17, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(inspectArchive(archive([{ name: './', type: '5' }]), LIMITS).entries).toBe(0);
  });

  it('refuses a member that would be written outside the workspace', () => {
    for (const name of ['../outside', './a/../../outside', '/etc/passwd', 'a/../../b', '..', 'a\\b', `./${'x/'.repeat(2100)}f`]) {
      expect([name.slice(0, 20), problem(archive([{ name, content: 'x' }]))]).toEqual([name.slice(0, 20), 'unsafe_path']);
    }
    // The old-style prefix field is part of the name.
    expect(problem(archive([{ name: 'passwd', prefix: '../etc', content: 'x' }]))).toBe('unsafe_path');
    expect(problem(archive([{ name: 'ok.txt', prefix: 'dir', content: 'x' }]))).toBe('accepted');
  });

  it('accepts a symbolic link to anywhere, and refuses anything stored beneath one', () => {
    // A virtual environment or a package store makes links like these; a link is only a name.
    expect(problem(archive([{ name: './venv/bin/python', type: '2', link: '/usr/bin/python3' }, { name: './up', type: '2', link: '../../outside' }]))).toBe('accepted');
    // The way an archive writes outside its directory: a link, then a member through it.
    expect(problem(archive([{ name: './out', type: '2', link: '/etc' }, { name: './out/passwd', content: 'x' }]))).toBe('unsafe_path');
    expect(problem(archive([{ name: './a/b/file', content: 'x' }, { name: './a/b', type: '2', link: '/tmp' }]))).toBe('unsafe_path');
    expect(problem(archive([{ name: './out', type: '2', link: '..' }, { name: './out/deeper/', type: '5' }]))).toBe('unsafe_path');
    expect(problem(archive([{ name: './l', type: '2', link: '' }]))).toBe('unsafe_link');
    expect(problem(archive([{ name: './l', type: '2', link: `/${'t/'.repeat(2100)}` }]))).toBe('unsafe_link');
  });

  it('refuses a hard link to anything that is not a member', () => {
    expect(problem(archive([{ name: './h', type: '1', link: '/etc/shadow' }]))).toBe('unsafe_link');
    expect(problem(archive([{ name: './h', type: '1', link: '../other-chat/secret' }]))).toBe('unsafe_link');
    expect(problem(archive([{ name: './h', type: '1', link: 'a/../../x' }]))).toBe('unsafe_link');
  });

  it('refuses devices, pipes, sparse files and extended headers', () => {
    for (const type of ['3', '4', '6', '7', 'S', 'x', 'g', 'D', 'M', 'V']) {
      expect([type, problem(archive([{ name: './thing', type }]))]).toEqual([type, 'unsupported_entry']);
    }
  });

  it('stops at its limits: archive size, unpacked size and number of entries', () => {
    const big = archive([{ name: './big', content: Buffer.alloc(200_000) }]);
    expect(problem(big, { ...LIMITS, maxArchiveBytes: big.byteLength - 1 })).toBe('archive_too_large');
    expect(problem(big, { ...LIMITS, maxUnpackedBytes: 199_999 })).toBe('workspace_too_large');
    // A small archive that unpacks to far more than is allowed is stopped while it is being read.
    const bomb = archive([{ name: './zeros', content: Buffer.alloc(8_000_000) }]);
    expect(bomb.byteLength).toBeLessThan(20_000);
    expect(problem(bomb)).toBe('workspace_too_large');
    const many = archive(Array.from({ length: 11 }, (_, index) => ({ name: `./f${index}` })));
    expect(problem(many, { ...LIMITS, maxEntries: 10 })).toBe('too_many_entries');
    expect(problem(many, { ...LIMITS, maxEntries: 11 })).toBe('accepted');
  });

  it('refuses what is not a whole gzip tar archive', () => {
    expect(problem(Buffer.from('not an archive'))).toBe('archive_unreadable');
    const whole = archive([{ name: './a', content: 'hello' }]);
    expect(problem(whole.subarray(0, whole.byteLength - 8))).toBe('archive_unreadable');
    // A size field that promises more than the archive holds.
    expect(problem(archive([{ name: './a', content: 'x', size: 5_000 }]))).toBe('archive_unreadable');
    expect(problem(archive([{ name: './d/', type: '5', content: 'x' }]))).toBe('archive_unreadable');
    // A size written in binary, as tar does from 8 GiB.
    const binary = tar([{ name: './a' }]);
    binary[124] = 0x80;
    expect(problem(gzipSync(binary))).toBe('workspace_too_large');
  });

  it('gives a changed archive a different hash', () => {
    const one = archive([{ name: './a', content: 'hello' }]);
    const two = archive([{ name: './a', content: 'hellp' }]);
    expect(inspectArchive(one, LIMITS).sha256).not.toBe(inspectArchive(two, LIMITS).sha256);
  });
});
