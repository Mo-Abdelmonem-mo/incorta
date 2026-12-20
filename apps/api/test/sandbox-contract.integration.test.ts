import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { sandboxes, sh } from './support/sandbox.js';

describe('harness sandbox interface on a real OpenSandbox sandbox', () => {
  let session: OpenSandboxSession;

  beforeAll(async () => {
    session = await sandboxes.create({ allowedHosts: [] });
  });

  afterAll(async () => {
    await session.destroy();
  });

  it('runs commands as an unprivileged user inside resource limits', async () => {
    const report = await sh(
      session,
      [
        'id -u',
        'pwd',
        'echo $HOME',
        "grep -E '^(CapEff|NoNewPrivs)' /proc/self/status | tr -s '\\t' ' '",
        'test -e /var/run/docker.sock && echo docker-socket-present || echo no-docker-socket',
        'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max',
        // The process checks below rely on pgrep being present.
        'command -v pgrep',
      ].join('; '),
    );
    expect(report.split('\n')).toEqual([
      '1000',
      '/workspace',
      '/home/node',
      'CapEff: 0000000000000000',
      'NoNewPrivs: 1',
      'no-docker-socket',
      String(2 * 1024 ** 3),
      '512',
      '/usr/bin/pgrep',
    ]);
  });

  it('round-trips text and binary files and reports missing paths as null', async () => {
    await session.writeTextFile({ path: 'notes/a.txt', content: 'one\ntwo\nthree\n' });
    const bytes = new Uint8Array([0, 255, 10, 13, 128]);
    await session.writeBinaryFile({ path: '/workspace/notes/b.bin', content: bytes });

    expect(await session.readTextFile({ path: 'notes/a.txt' })).toBe('one\ntwo\nthree\n');
    expect(await session.readTextFile({ path: 'notes/a.txt', startLine: 2, endLine: 2 })).toBe('two');
    expect(await session.readBinaryFile({ path: 'notes/b.bin' })).toEqual(bytes);
    expect(await session.stat({ path: 'notes/a.txt' })).toEqual({ type: 'file', size: 14 });
    expect((await session.stat({ path: 'notes' }))?.type).toBe('directory');
    expect((await session.listDirectory({ path: 'notes' }))?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'a.txt', type: 'file' },
      { name: 'b.bin', type: 'file' },
    ]);
    // Written by the API, owned by the sandbox user, visible to the agent's own tools.
    expect(await sh(session, 'stat -c %U notes/a.txt && cat notes/a.txt | wc -l')).toBe('node\n3');

    expect(await session.readTextFile({ path: 'missing.txt' })).toBeNull();
    expect(await session.stat({ path: 'missing.txt' })).toBeNull();
    expect(await session.listDirectory({ path: 'missing-dir' })).toBeNull();
    expect(await session.deleteFile({ path: 'missing.txt' })).toBe(false);
    expect(await session.deleteFile({ path: 'notes/b.bin' })).toBe(true);
    expect(await session.stat({ path: 'notes/b.bin' })).toBeNull();
  });

  it('returns exit status, stdout and stderr, and honours env and working directory', async () => {
    const result = await session.run({
      command: 'echo "$GREETING from $(pwd)"; echo problem >&2; exit 7',
      env: { GREETING: 'hello' },
      workingDirectory: '/tmp',
    });
    expect(result).toEqual({ exitCode: 7, stdout: 'hello from /tmp\n', stderr: 'problem\n' });

    const limited = await session.run({ command: 'printf 1234567890', maxOutputLength: 4 });
    expect(limited).toMatchObject({ exitCode: 0, stdout: '1234', stdoutLength: 10 });
  });

  it('streams process output while the process is still running', async () => {
    const process = await session.spawn({ command: 'echo first; sleep 2; echo second' });
    const reader = process.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const startedAt = Date.now();
    const first = await reader.read();
    const firstChunkMs = Date.now() - startedAt;
    let rest = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += chunk.value;

    expect(first.value).toBe('first\n');
    expect(firstChunkMs).toBeLessThan(1500);
    expect(rest).toBe('second\n');
    expect(await process.wait()).toEqual({ exitCode: 0 });
  });

  it('kills a running process and leaves nothing behind', async () => {
    const process = await session.spawn({ command: 'echo started; exec sleep 300' });
    await process.stdout.getReader().read();
    const killedAt = Date.now();
    await process.kill();
    await process.kill();
    expect(await process.wait()).toEqual({ exitCode: 143 });
    expect(Date.now() - killedAt).toBeLessThan(5000);
    expect(await sh(session, "pgrep -fx 'sleep 300' | wc -l")).toBe('0');
  });

  it('terminates the process when the abort signal fires', async () => {
    const abort = new AbortController();
    const process = await session.spawn({ command: 'exec sleep 300', abortSignal: abort.signal });
    abort.abort(new Error('user pressed stop'));
    await expect(process.wait()).rejects.toThrow('user pressed stop');
    expect(await sh(session, "pgrep -fx 'sleep 300' | wc -l")).toBe('0');
  });

  it('refuses a writable stdin instead of pretending to support it', async () => {
    await expect(session.spawn({ command: 'cat', stdin: true })).rejects.toThrow(/stdin/);
  });

  it('serves an app on port 8080 to the host and survives a reconnect and a pause', async () => {
    const marker = `marker-${crypto.randomUUID()}`;
    await session.writeTextFile({ path: 'site/index.html', content: marker });
    const server = await session.spawn({
      command: `cd site && exec node -e "require('http').createServer((q,s)=>s.end(require('fs').readFileSync('index.html'))).listen(${PREVIEW_PORT},'0.0.0.0',()=>console.log('up'))"`,
    });
    await server.stdout.getReader().read();

    const endpoint = await session.getPortEndpoint({ port: PREVIEW_PORT });
    const fetchPreview = async (url: string, headers?: Readonly<Record<string, string>>) =>
      (await fetch(url, { headers: { ...headers } })).text();
    expect(await fetchPreview(endpoint.url, endpoint.headers)).toBe(marker);
    await expect(session.getPortEndpoint({ port: 9999 })).rejects.toThrow(/not exposed/);

    // A second handle, as after an API restart: same sandbox, same files, server still running.
    const reattached = await sandboxes.resume(session.id, { allowedHosts: [] });
    expect(reattached.id).toBe(session.id);
    expect(await reattached.readTextFile({ path: 'site/index.html' })).toBe(marker);
    const again = await reattached.getPortEndpoint({ port: PREVIEW_PORT });
    expect(await fetchPreview(again.url, again.headers)).toBe(marker);

    // Stop keeps the sandbox identity and files; resume brings it back.
    await reattached.stop();
    await reattached.stop();
    await reattached.close();
    const resumed = await sandboxes.resume(session.id, { allowedHosts: [] });
    expect(await resumed.readTextFile({ path: 'site/index.html' })).toBe(marker);
    expect((await resumed.run({ command: 'echo alive' })).stdout).toBe('alive\n');
    await resumed.close();
  });
});
