import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { sandboxes, sh } from './support/sandbox.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface Listing {
  path: string;
  entries: Array<{ name: string; path: string; type: string; size: number }>;
  truncated: boolean;
}
interface FileView {
  path: string;
  size: number;
  kind: string;
  mediaType: string | null;
  content: string | null;
  truncated: boolean;
}
interface SandboxView {
  status: string;
  previewLive: boolean;
}

/** One request to the preview gateway. Node does not resolve `*.preview.localhost`, so the address is loopback and the host name a header. */
function throughGateway(previewUrl: string): Promise<{ status: number; body: string }> {
  const url = new URL(previewUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: url.port, path: '/', setHost: false, headers: { host: url.host }, agent: false });
    request.on('error', reject);
    request.on('response', (response) => {
      const parts: Buffer[] = [];
      response.on('data', (part: Buffer) => parts.push(part));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') });
      });
    });
    request.end();
  });
}

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * The workspace API against real sandboxes. No agent runs: each chat is given a sandbox
 * directly, and the files are written the way an agent's commands would write them.
 */
describe('workspace files and preview of a real sandbox', () => {
  const config = testConfig();
  let api: TestApi;
  let alice: TestUser;
  let mallory: TestUser;
  let chatId: string;
  let otherChatId: string;
  let sandbox: OpenSandboxSession;
  let otherSandbox: OpenSandboxSession;

  const files = (user: TestUser, chat: string, path: string): Promise<Response> =>
    user.request('GET', `/chats/${chat}/files?path=${encodeURIComponent(path)}`);
  const content = (user: TestUser, chat: string, path: string): Promise<Response> =>
    user.request('GET', `/chats/${chat}/files/content?path=${encodeURIComponent(path)}`);
  const codeOf = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { code: string }).code];

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    [alice, mallory] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
    [sandbox, otherSandbox] = await Promise.all([sandboxes.create({ allowedHosts: [] }), sandboxes.create({ allowedHosts: [] })]);
    chatId = (await alice.createChat()).id;
    otherChatId = (await mallory.createChat()).id;
    await api.database.query('update chats set sandbox_id = $2 where id = $1', [chatId, sandbox.id]);
    await api.database.query('update chats set sandbox_id = $2 where id = $1', [otherChatId, otherSandbox.id]);

    await sh(
      sandbox,
      [
        'mkdir -p /workspace/src/deep /workspace/empty /tmp/outside',
        "printf 'export const a = 1;\\n' > /workspace/src/index.ts",
        "printf 'héllo wörld' > /workspace/src/deep/utf8.txt",
        "printf '<script>alert(1)</script>' > /workspace/page.html",
        `printf '%s' '${PNG_BASE64}' | base64 -d > /workspace/pixel.png`,
        "printf '\\000\\001\\002binary' > /workspace/blob.bin",
        'head -c 1500000 /dev/zero | tr "\\0" "a" > /workspace/large.txt',
        "printf 'top secret' > /tmp/outside/secret.txt",
        'ln -s /tmp/outside/secret.txt /workspace/link-to-secret',
        'ln -s /tmp/outside /workspace/link-to-directory',
        'ln -s /etc/passwd /workspace/src/passwd',
        'ln -s src/index.ts /workspace/link-inside',
        "touch '/workspace/odd name\twith tab'",
      ].join(' && '),
    );
    await sh(otherSandbox, "printf 'belongs to mallory' > /workspace/theirs.txt");
  });

  afterAll(async () => {
    await Promise.all([sandbox.destroy().catch(() => undefined), otherSandbox.destroy().catch(() => undefined)]);
    await api.close();
  });

  it('lists one directory at a time, directories first, without following links', async () => {
    const root = (await (await files(alice, chatId, '')).json()) as Listing;
    expect(root.path).toBe('');
    expect(root.truncated).toBe(false);
    expect(root.entries.map((entry) => [entry.name, entry.type])).toEqual([
      ['empty', 'directory'],
      ['src', 'directory'],
      ['blob.bin', 'file'],
      ['large.txt', 'file'],
      ['link-inside', 'symlink'],
      ['link-to-directory', 'symlink'],
      ['link-to-secret', 'symlink'],
      ['odd name\twith tab', 'file'],
      ['page.html', 'file'],
      ['pixel.png', 'file'],
    ]);
    expect(root.entries.find((entry) => entry.name === 'large.txt')?.size).toBe(1_500_000);

    const nested = (await (await files(alice, chatId, 'src')).json()) as Listing;
    expect(nested.entries.map((entry) => entry.path)).toEqual(['src/deep', 'src/index.ts', 'src/passwd']);
    expect(((await (await files(alice, chatId, 'empty')).json()) as Listing).entries).toEqual([]);
  });

  it('returns text as text, an image as an image, and anything else as not viewable', async () => {
    expect(await (await content(alice, chatId, 'src/index.ts')).json()).toEqual({
      path: 'src/index.ts', size: 20, kind: 'text', mediaType: 'text/plain', content: 'export const a = 1;\n', truncated: false,
    } satisfies FileView);
    expect(((await (await content(alice, chatId, 'src/deep/utf8.txt')).json()) as FileView).content).toBe('héllo wörld');
    expect(await (await content(alice, chatId, 'pixel.png')).json()).toMatchObject({ kind: 'image', mediaType: 'image/png', content: PNG_BASE64 });
    expect(await (await content(alice, chatId, 'blob.bin')).json()).toMatchObject({ kind: 'binary', content: null });

    // A page the agent wrote comes back as a JSON string, never as a document of the application's origin.
    const page = await content(alice, chatId, 'page.html');
    expect(page.headers.get('content-type')).toMatch(/^application\/json/);
    expect(((await page.json()) as FileView).content).toBe('<script>alert(1)</script>');

    const large = (await (await content(alice, chatId, 'large.txt')).json()) as FileView;
    expect([large.size, large.truncated, large.content?.length]).toEqual([1_500_000, true, 1024 * 1024]);
    // A link that stays inside the workspace is followed.
    expect(((await (await content(alice, chatId, 'link-inside')).json()) as FileView).content).toBe('export const a = 1;\n');
  });

  it('does not follow a path or a symbolic link out of the workspace', async () => {
    for (const path of ['link-to-secret', 'link-to-directory/secret.txt', 'src/passwd', 'missing.txt']) {
      expect([path, ...(await codeOf(await content(alice, chatId, path)))]).toEqual([path, 404, 'file_not_found']);
    }
    expect(await codeOf(await files(alice, chatId, 'link-to-directory'))).toEqual([404, 'file_not_found']);
    for (const path of ['../tmp/outside/secret.txt', 'src/../../etc/passwd', '..']) {
      expect([path, ...(await codeOf(await content(alice, chatId, path)))]).toEqual([path, 400, 'invalid_path']);
    }
    expect(await codeOf(await content(alice, chatId, 'src'))).toEqual([400, 'invalid_path']);
    expect(await codeOf(await files(alice, chatId, 'src/index.ts'))).toEqual([400, 'invalid_path']);
    // Shell syntax in a path is data: nothing is executed and nothing is found.
    expect(await codeOf(await content(alice, chatId, '$(touch /workspace/pwned).txt'))).toEqual([404, 'file_not_found']);
    expect(await codeOf(await content(alice, chatId, '"; touch /workspace/pwned; "'))).toEqual([404, 'file_not_found']);
    expect(await sh(sandbox, 'ls /workspace | grep -c pwned || true')).toBe('0');
  });

  it("gives each user only their own chat's files", async () => {
    expect(((await (await content(mallory, otherChatId, 'theirs.txt')).json()) as FileView).content).toBe('belongs to mallory');
    expect((await content(alice, chatId, 'theirs.txt')).status).toBe(404);
    expect((await content(mallory, chatId, 'src/index.ts')).status).toBe(404);
    expect((await files(mallory, chatId, '')).status).toBe(404);
    expect((await mallory.request('GET', `/chats/${chatId}/sandbox`)).status).toBe(404);
  });

  it('reports the sandbox as ready and says when a server is answering on the preview port', async () => {
    const idle = await alice.json<SandboxView>('GET', `/chats/${chatId}/sandbox`);
    expect(idle).toMatchObject({ status: 'ready', previewLive: false });
    // The answer no longer says where the sandbox's port is published.
    expect(JSON.stringify(idle)).not.toContain(config.preview.upstreamHost);
    // The port is published on loopback, or with Docker on native Linux on the docker0 address.
    // That, and not the gateway, is what keeps other machines from it: the sandbox server has no
    // access token for a published port.
    const published = new URL((await sandboxes.inspect(sandbox.id))?.previewUrl ?? '');
    expect(published.hostname).toBe(config.preview.upstreamHost);
    expect(published.hostname).toMatch(process.platform === 'linux' ? /^(127|172)\./ : /^127\./);
    expect(Number(published.port)).toBeGreaterThanOrEqual(40000);
    expect(Number(published.port)).toBeLessThanOrEqual(40999);

    const preview = await alice.json<{ url: string }>('POST', `/chats/${chatId}/preview-session`);
    expect(new URL(preview.url).hostname).toMatch(/^[0-9a-f]{40}\.preview\.localhost$/);
    // Nothing is listening yet: the owner gets the gateway's own page.
    expect((await throughGateway(preview.url)).status).toBeGreaterThanOrEqual(502);

    await sh(sandbox, `nohup node -e "require('http').createServer((q,s)=>s.end('preview ok')).listen(8080)" >/dev/null 2>&1 </dev/null &`);
    await until(async () => (await alice.json<SandboxView>('GET', `/chats/${chatId}/sandbox`)).previewLive, 20_000);
    // The preview is on its own origin: the application's host name is localhost, the preview's is not.
    expect(await throughGateway(preview.url)).toEqual({ status: 200, body: 'preview ok' });
    expect(new URL(preview.url).hostname).not.toBe('localhost');
    // Another user cannot get an address for this chat.
    expect((await mallory.request('POST', `/chats/${chatId}/preview-session`)).status).toBe(404);
  });

  it('reports a sandbox that no longer exists as absent, and file access as not ready', async () => {
    await otherSandbox.destroy();
    await until(async () => (await mallory.json<SandboxView>('GET', `/chats/${otherChatId}/sandbox`)).status === 'none', 20_000);
    expect(await codeOf(await files(mallory, otherChatId, ''))).toEqual([409, 'sandbox_not_ready']);
  });
});
