import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetTestData, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

/** Stands for anything a request, a statement or a credential holds. It may appear in no answer and in no log line. */
const SECRET = 'canary-7f3a';

describe('what an error says', () => {
  const config = testConfig();
  let api: TestApi;
  let user: TestUser;

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    user = await TestUser.signIn(api.url);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  const expectNothingSaid = (text: string): void => {
    expect(text).not.toContain('canary');
    expect(api.logs.join('\n')).not.toContain('canary');
  };
  const post = (path: string, body: string): Promise<Response> =>
    fetch(`${api.url}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('does not repeat a body that is not JSON, such as a sign-in with its password', async () => {
    for (const body of [SECRET, `{"password":${SECRET}`, `{"email":"a@example.test","password":"${SECRET}"x`]) {
      const response = await post('/session/sign-in', body);
      const text = await response.text();
      expect([response.status, JSON.parse(text)]).toEqual([400, { code: 'invalid_input', message: 'The request could not be read.' }]);
      expectNothingSaid(text);
    }
  });

  it('does not repeat a path nothing answers, nor one that cannot be decoded, nor a body that is too large', async () => {
    const answers = [
      [await fetch(`${api.url}/api/${SECRET}?key=${SECRET}`), 404, 'not_found'],
      [await user.request('GET', `/chats/%E0%A4%A-${SECRET}`), 400, 'invalid_input'],
      [await post('/session/sign-in', JSON.stringify({ email: SECRET.repeat(20_000) })), 413, 'request_too_large'],
    ] as const;
    for (const [response, status, code] of answers) {
      const text = await response.text();
      expect([response.status, (JSON.parse(text) as { code?: string }).code]).toEqual([status, code]);
      expectNothingSaid(text);
    }
  });

  it('says as little when the session check ahead of an upload fails', async () => {
    const query = api.database.query.bind(api.database);
    vi.spyOn(api.database, 'query').mockImplementation((text: string, values?: unknown[]) =>
      text.includes('from auth_sessions') ? Promise.reject(new Error(`connection lost near "${SECRET}"`)) : query(text, values),
    );
    const response = await user.request('POST', '/chats/00000000-0000-4000-8000-000000000000/attachments', undefined, { 'content-type': 'text/plain' }, new TextEncoder().encode(SECRET));
    const text = await response.text();
    expect([response.status, (JSON.parse(text) as { code?: string }).code]).toEqual([500, 'internal_error']);
    expectNothingSaid(text);
  });

  it('answers a failure nobody foresaw without its message, and logs its kind and place only', async () => {
    const query = api.database.query.bind(api.database);
    vi.spyOn(api.database, 'query').mockImplementation((text: string, values?: unknown[]) => {
      if (!text.includes('from chats')) return query(text, values);
      const failure = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"\nsecond line ${SECRET}`), { code: '22P02', detail: SECRET, where: SECRET });
      failure.name = 'DatabaseError';
      return Promise.reject(failure);
    });
    const logged = api.logs.length;
    const response = await user.request('GET', '/chats');
    const text = await response.text();
    expect([response.status, JSON.parse(text)]).toEqual([500, { code: 'internal_error', message: 'Something went wrong on the server.' }]);
    expectNothingSaid(text);
    // Enough to find it by: what failed, answering which route, and where in the code.
    const line = api.logs.slice(logged).join('\n');
    expect(line).toContain('GET /api/chats failed: DatabaseError 22P02');
    expect(line).toMatch(/\n {4}at /);
  });
});
