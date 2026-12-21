import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

interface Uploaded {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

describe('attachments and workspace access', () => {
  const config = testConfig();
  let api: TestApi;
  let runner: ScriptedRunner;
  let alice: TestUser;
  let mallory: TestUser;

  const upload = (user: TestUser, chatId: string, name: string, mediaType: string, data: Uint8Array): Promise<Response> =>
    user.request('POST', `/chats/${chatId}/attachments`, undefined, {
      'content-type': mediaType,
      'x-file-name': encodeURIComponent(name),
    }, data);

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    [alice, mallory] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
  });

  afterAll(async () => {
    await api.close();
  });

  it('stores an attachment, sends it with one message only, and hands its bytes to the agent', async () => {
    const chat = await alice.createChat();
    const stored = await upload(alice, chat.id, 'notes.txt', 'text/plain', new TextEncoder().encode('remember the milk'));
    expect(stored.status).toBe(201);
    const file = (await stored.json()) as Uploaded;
    expect(file).toMatchObject({ name: 'notes.txt', mediaType: 'text/plain', size: 17 });

    await readStream(await alice.request('POST', `/chats/${chat.id}/turns`, { message: { id: 'm1', text: 'read it', attachmentIds: [file.id] } }));
    const sent = runner.runs.at(-1);
    expect(sent?.attachments.map((item) => [item.name, new TextDecoder().decode(item.data)])).toEqual([['notes.txt', 'remember the milk']]);

    const opened = await alice.json<{ messages: Array<{ parts: unknown[] }> }>('GET', `/chats/${chat.id}`);
    expect(opened.messages[0]?.parts).toEqual([
      { type: 'text', text: 'read it' },
      { type: 'file', mediaType: 'text/plain', filename: 'notes.txt', url: `/api/chats/${chat.id}/attachments/${file.id}` },
    ]);

    // The same attachment cannot ride on a second message, and no turn is started for the attempt.
    const before = runner.runs.length;
    const again = await alice.request('POST', `/chats/${chat.id}/turns`, { message: { id: 'm2', text: 'again', attachmentIds: [file.id] } });
    expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([422, 'attachment_not_found']);
    expect(runner.runs).toHaveLength(before);
    expect((await api.database.query('select 1 from turns where chat_id = $1', [chat.id])).rowCount).toBe(1);
  });

  it('judges an image by its bytes, and never serves an upload as a document', async () => {
    const chat = await alice.createChat();
    const image = (await (await upload(alice, chat.id, 'shot.png', 'image/png', PNG)).json()) as Uploaded;
    expect(image.mediaType).toBe('image/png');
    const served = await alice.request('GET', `/chats/${chat.id}/attachments/${image.id}`);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG);

    // Script that claims to be an image or a page is stored as plain data and offered only as a download.
    const script = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    for (const [name, type] of [['evil.svg', 'image/svg+xml'], ['page.html', 'text/html'], ['fake.png', 'image/png']] as const) {
      const stored = (await (await upload(alice, chat.id, name, type, script)).json()) as Uploaded;
      const response = await alice.request('GET', `/chats/${chat.id}/attachments/${stored.id}`);
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    }
  });

  it('reduces a hostile file name to a plain one', async () => {
    const chat = await alice.createChat();
    const names = ['../../etc/passwd', 'C:\\Windows\\system32\\cmd.exe', '$(rm -rf ~).sh', '"; rm x; ".txt', '.bashrc', '\u202Egnp.exe', ''];
    const stored: string[] = [];
    for (const name of names) {
      stored.push(((await (await upload(alice, chat.id, name, 'application/octet-stream', PNG)).json()) as Uploaded).name);
    }
    expect(stored).toEqual(['passwd', 'cmd.exe', '__rm -rf __.sh', '__ rm x_ _.txt', 'bashrc', '_gnp.exe', 'file']);
  });

  it('refuses an upload that is empty, too large, of no valid type, or one too many', async () => {
    const chat = await alice.createChat();
    const code = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { code: string }).code];
    expect(await code(await upload(alice, chat.id, 'empty.txt', 'text/plain', new Uint8Array()))).toEqual([400, 'empty_attachment']);
    expect(await code(await upload(alice, chat.id, 'big.bin', 'application/octet-stream', new Uint8Array(5 * 1024 * 1024 + 1)))).toEqual([413, 'attachment_too_large']);
    expect(await code(await upload(alice, chat.id, 'odd', 'not a type', PNG))).toEqual([415, 'unsupported_media_type']);
    expect((await upload(alice, chat.id, 'limit.bin', 'application/octet-stream', new Uint8Array(5 * 1024 * 1024).fill(1))).status).toBe(201);
    for (let index = 0; index < 7; index += 1) {
      expect((await upload(alice, chat.id, `f${index}.txt`, 'text/plain', PNG)).status).toBe(201);
    }
    expect(await code(await upload(alice, chat.id, 'ninth.txt', 'text/plain', PNG))).toEqual([429, 'too_many_attachments']);
    const five = { message: { id: 'many', text: 'x', attachmentIds: Array.from({ length: 5 }, () => crypto.randomUUID()) } };
    expect(await code(await alice.request('POST', `/chats/${chat.id}/turns`, five))).toEqual([400, 'invalid_input']);
  });

  it('marks every API answer as not a page: no framing, no type guessing, nothing loadable', async () => {
    for (const response of [await alice.request('GET', '/chats'), await fetch(`${api.url}/api/chats`), await fetch(`${api.url}/api/health`)]) {
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
      await response.arrayBuffer();
    }
  });

  it('answers an attachment upload without a session before its body is sent', async () => {
    const chat = await alice.createChat();
    const target = new URL(`${api.url}/api/chats/${chat.id}/attachments`);
    // Five megabytes announced, twelve bytes sent: an answer can only come from a check made before the body is read.
    const answer = await new Promise<{ status: number; code: string }>((resolve, reject) => {
      const upload = httpRequest({
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(5 * 1024 * 1024) },
      });
      const timer = setTimeout(() => {
        upload.destroy();
        reject(new Error('No answer while the body was held back.'));
      }, 8000);
      upload.on('error', () => undefined);
      upload.on('response', (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (part: string) => (text += part));
        response.on('end', () => {
          clearTimeout(timer);
          upload.destroy();
          resolve({ status: response.statusCode ?? 0, code: (JSON.parse(text) as { code: string }).code });
        });
      });
      upload.write('held back...');
    });
    expect(answer).toEqual({ status: 401, code: 'not_signed_in' });
  });

  it("keeps one user's attachments, files and sandbox out of another user's reach", async () => {
    const chat = await alice.createChat();
    const mine = (await (await upload(alice, chat.id, 'private.txt', 'text/plain', PNG)).json()) as Uploaded;
    const theirs = await mallory.createChat();

    const attempts = await Promise.all([
      mallory.request('GET', `/chats/${chat.id}/attachments/${mine.id}`),
      mallory.request('DELETE', `/chats/${chat.id}/attachments/${mine.id}`),
      upload(mallory, chat.id, 'x.txt', 'text/plain', PNG),
      mallory.request('GET', `/chats/${chat.id}/sandbox`),
      mallory.request('GET', `/chats/${chat.id}/files`),
      mallory.request('GET', `/chats/${chat.id}/files/content?path=a.txt`),
      // Through a chat Mallory does own.
      mallory.request('GET', `/chats/${theirs.id}/attachments/${mine.id}`),
    ]);
    expect(attempts.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    const smuggled = await mallory.request('POST', `/chats/${theirs.id}/turns`, { message: { id: 'steal', text: 'x', attachmentIds: [mine.id] } });
    expect(smuggled.status).toBe(422);
    // It is still there for its owner.
    expect((await alice.request('GET', `/chats/${chat.id}/attachments/${mine.id}`)).status).toBe(200);
    expect((await fetch(`${api.url}/api/chats/${chat.id}/attachments/${mine.id}`)).status).toBe(401);
  });

  it('reports the sandbox as absent, then starting, and refuses file access and unsafe paths without one', async () => {
    const chat = await alice.createChat();
    expect(await alice.json('GET', `/chats/${chat.id}/sandbox`)).toEqual({ status: 'none', previewLive: false, lifecycle: { state: 'none', savedAt: null, error: null } });
    const files = await alice.request('GET', `/chats/${chat.id}/files`);
    expect([files.status, ((await files.json()) as { code: string }).code]).toEqual([409, 'sandbox_not_ready']);
    for (const path of ['../etc/passwd', 'a/../../b', '..', 'a/../../workspace-other/x']) {
      const response = await alice.request('GET', `/chats/${chat.id}/files/content?path=${encodeURIComponent(path)}`);
      expect([path, response.status, ((await response.json()) as { code: string }).code]).toEqual([path, 400, 'invalid_path']);
    }

    // While the first turn is creating the sandbox, the chat has no sandbox id yet.
    await api.database.query(
      `insert into turns (chat_id, owner_id, client_request_id, status, assistant_message_id, agent_id, provider_id, model_id, reserved_microusd)
       select id, owner_id, 'starting', 'running', 'a1', agent_id, provider_id, model_id, 0 from chats where id = $1`,
      [chat.id],
    );
    expect(await alice.json('GET', `/chats/${chat.id}/sandbox`)).toMatchObject({ status: 'starting' });
  });
});
