import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { inspectSessionArchive, nativeSessionId, resumeStateOf } from './agent-session-archive.js';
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
  /** Keeps the GNU header although a prefix is written. */
  gnu?: boolean;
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
  // The prefix field belongs to the POSIX header; GNU tar's own has other things in its place.
  block.write(member.prefix === undefined || member.gnu === true ? 'ustar  \0' : 'ustar\x0000', 257, 'latin1');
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
    // In a GNU header tar does not read those bytes as a name: the link is `out`, not `p/out`.
    const out: Member = { name: 'out', prefix: 'p', type: '2', link: '/etc' };
    expect(problem(archive([out, { name: 'out/passwd', content: 'x' }]))).toBe('accepted');
    expect(problem(archive([{ ...out, gnu: true }, { name: 'out/passwd', content: 'x' }]))).toBe('unsafe_path');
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
    // Inside the workspace by its name, but not something this archive holds.
    expect(problem(archive([{ name: './h', type: '1', link: './not-there' }]))).toBe('unsafe_link');
    expect(problem(archive([{ name: './d/', type: '5' }, { name: './h', type: '1', link: './d' }]))).toBe('unsafe_link');
    // To a file, and to another hard link, in either order.
    expect(problem(archive([{ name: './h2', type: '1', link: 'h' }, { name: './h', type: '1', link: './f' }, { name: './f', content: 'x' }]))).toBe('accepted');
  });

  it('refuses a hard link to a symbolic link, or to anything by a path through one', () => {
    const out: Member = { name: './out', type: '2', link: '/etc' };
    // The link itself: tar would make a second name for it, which is not needed and is refused.
    expect(problem(archive([out, { name: './h', type: '1', link: './out' }]))).toBe('unsafe_link');
    expect(problem(archive([out, { name: './h', type: '1', link: 'out/hostname' }]))).toBe('unsafe_link');
    expect(problem(archive([{ name: './h', type: '1', link: './a/b/out/x/y' }, { name: './a/b/out', type: '2', link: '..' }]))).toBe('unsafe_link');
    // A parent that is a link and a `..` that would hide it.
    expect(problem(archive([{ name: './f', content: 'x' }, out, { name: './h', type: '1', link: 'out/../f' }]))).toBe('unsafe_link');
    // A file that a later member of the same name turns into a link.
    expect(problem(archive([{ name: './f', content: 'x' }, { name: './h', type: '1', link: 'f' }, { name: './f', type: '2', link: '/etc/passwd' }]))).toBe('unsafe_link');
    // A long target is held to the same.
    const deep = `./${'deep/'.repeat(30)}file`;
    expect(problem(archive([{ name: deep, content: 'x' }, { name: './h', type: '1', link: deep }]))).toBe('accepted');
    expect(problem(archive([{ name: './deep', type: '2', link: '/' }, { name: './h', type: '1', link: deep }]))).toBe('unsafe_link');
    // A link that claims to have content is not one tar wrote.
    expect(problem(archive([{ name: './l', type: '2', link: 'x', content: 'body' }]))).toBe('archive_unreadable');
  });

  it('refuses anything after the end of the archive that tar could still read as a member', () => {
    const end = Buffer.alloc(1024);
    const first = tar([{ name: './a', content: 'A' }]).subarray(0, 1024);
    const hidden = tar([{ name: './out', type: '2', link: '/etc' }, { name: './out/passwd', content: 'x' }]);
    expect(problem(gzipSync(Buffer.concat([first, end])))).toBe('accepted');
    // No end mark at all, and padding to a full record after it: both are what tar writes or reads.
    expect(problem(gzipSync(first))).toBe('accepted');
    expect(problem(gzipSync(Buffer.concat([first, Buffer.alloc(10_240)])))).toBe('accepted');
    // One empty block and then members that were never looked at.
    expect(problem(gzipSync(Buffer.concat([first, Buffer.alloc(512), hidden])))).toBe('archive_unreadable');
    expect(problem(gzipSync(Buffer.concat([first, end, hidden])))).toBe('archive_unreadable');
    expect(problem(gzipSync(Buffer.concat([first, end, Buffer.from([1])])))).toBe('archive_unreadable');
    // Less than a block left over, and not empty.
    expect(problem(gzipSync(Buffer.concat([first, Buffer.from('tail')])))).toBe('archive_unreadable');
    // A long name announced for a member that never comes.
    const dangling = tar([{ name: `./${'n'.repeat(120)}`, content: 'x' }]).subarray(0, 1024);
    expect(problem(gzipSync(Buffer.concat([first, dangling, end])))).toBe('archive_unreadable');
  });

  it('refuses a file whose name ends in a slash, which tar unpacks as a directory without skipping its content', () => {
    const hidden = tar([{ name: './smuggled', content: 'S' }]).subarray(0, 1024);
    expect(problem(archive([{ name: './d/', content: hidden }]))).toBe('unsupported_entry');
    expect(problem(archive([{ name: './d/' }]))).toBe('unsupported_entry');
    expect(problem(archive([{ name: './l/', type: '2', link: 'x' }]))).toBe('unsupported_entry');
    expect(problem(archive([{ name: `./${'deep/'.repeat(30)}`, content: 'x' }]))).toBe('unsupported_entry');
    expect(problem(archive([{ name: './d/', type: '5' }, { name: './d', type: '5' }]))).toBe('accepted');
  });

  it('refuses a header tar would skip, with members hidden in what it calls content', () => {
    // GNU tar does not treat a block with a wrong checksum as a header: it moves on to the next
    // block that is one. Here that block lies in the content of the member before it.
    const hidden = tar([{ name: './smuggled', content: 'S' }]).subarray(0, 1024);
    const cover = tar([{ name: './a', content: 'A' }, { name: './cover', content: hidden }]);
    expect(problem(gzipSync(cover))).toBe('accepted');
    cover.write('000001', 1024 + 148);
    expect(problem(gzipSync(cover))).toBe('archive_unreadable');
    // A size that is not plain octal is read differently by different readers.
    for (const field of ['0000000001x\0', '00000000009\0', '000 0000001\0', '+0000000001\0', '\x0000000002000', '\0'.repeat(12)]) {
      const odd = tar([{ name: './a', content: 'A' }]);
      odd.write(field, 124, 'latin1');
      odd.write('        ', 148);
      odd.write(`${odd.subarray(0, 512).reduce((total, byte) => total + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
      expect([field, problem(gzipSync(odd))]).toEqual([field, 'archive_unreadable']);
    }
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

describe('checking an archive of an agent session', () => {
  const ID = '0f9a3c52-7a45-4c52-9f7e-0123456789ab';
  const CLAUDE = `.claude/projects/-workspace/${ID}`;
  const session = (members: Member[], agent: 'claude-code' | 'codex' | 'opencode' = 'claude-code', id = ID): string => {
    try {
      inspectSessionArchive(archive(members), agent, id);
    } catch (error) {
      if (error instanceof WorkspaceArchiveError) return error.problem;
      throw error;
    }
    return 'accepted';
  };

  it('accepts the files of that one conversation, for each agent', () => {
    expect(session([{ name: `${CLAUDE}.jsonl`, content: '{}' }, { name: `${CLAUDE}/subagents/agent-a1.jsonl`, content: '{}' }])).toBe('accepted');
    expect(session([{ name: `.codex/sessions/2026/12/22/rollout-2026-12-22T12-55-50-${ID}.jsonl`, content: '{}' }], 'codex')).toBe('accepted');
    expect(session([{ name: '.local/share/opencode/session-export.json', content: '{}' }], 'opencode', 'ses_d622d3d8affeBw8Kd2SgIxN0z8')).toBe('accepted');
  });

  it('refuses every other file, and links and directories, wherever they are', () => {
    const good: Member = { name: `${CLAUDE}.jsonl`, content: '{}' };
    for (const name of ['.claude/.credentials.json', '.claude.json', '.claude/settings.json', '.codex/auth.json', '.bashrc', '.claude/projects/-workspace/another.jsonl', `${CLAUDE}/../../../settings.json`, `/home/node/${CLAUDE}.jsonl`]) {
      expect([name, session([good, { name, content: 'x' }])]).toEqual([name, 'unsafe_path']);
    }
    expect(session([good, { name: `${CLAUDE}/link`, type: '2', link: '/etc/passwd' }])).toBe('unsafe_path');
    expect(session([good, { name: `${CLAUDE}/link`, type: '1', link: `${CLAUDE}.jsonl` }])).toBe('unsafe_path');
    expect(session([good, { name: `${CLAUDE}/`, type: '5' }])).toBe('unsafe_path');
    // One agent's files are not another's, and an archive of nothing is not a session.
    expect(session([good], 'codex')).toBe('unsafe_path');
    expect(session([])).toBe('archive_unreadable');
  });

  it('takes only the name of the conversation out of the stored agent state, and only when it is one', () => {
    const stored = { type: 'resume-session', data: { claudeSessionId: ID, bridge: { port: 1, privateKey: 'canary-key' }, sandboxCredentialEnvironment: { ANTHROPIC_API_KEY: 'canary-placeholder' } } };
    expect(nativeSessionId('claude-code', stored)).toBe(ID);
    expect(resumeStateOf({ agentId: 'claude-code', nativeId: ID })).toEqual({ type: 'resume-session', harnessId: 'claude-code', specificationVersion: 'harness-v1', data: { claudeSessionId: ID } });
    for (const claudeSessionId of [`${ID}'; id #`, '../x', '', 7, undefined]) expect(nativeSessionId('claude-code', { data: { claudeSessionId } })).toBeUndefined();
    for (const state of [null, undefined, 'text', {}, { data: null }]) expect(nativeSessionId('codex', state)).toBeUndefined();
    expect(() => inspectSessionArchive(archive([]), 'codex', '.*')).toThrow('unsafe_path');
  });
});
