import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'canary admin password';
const MESSAGE = 'canary-message-text';
const PROMPT = 'canary-prompt-text';
const PROVIDER_KEY = 'canary-provider-key-0123456789abcdef';

interface AuditRecord {
  id: number;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: Record<string, unknown> | null;
}

describe('the audit log', () => {
  const config = testConfig();
  let api: TestApi;
  let runner: ScriptedRunner;
  let admin: TestUser;

  const records = (): Promise<AuditRecord[]> => admin.json<AuditRecord[]>('GET', '/admin/audit?limit=200');
  const done = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await admin.request(method, path, body);
    const text = await response.text();
    expect([`${method} ${path}`, response.ok]).toEqual([`${method} ${path}`, true]);
    return text === '' ? undefined : (JSON.parse(text) as unknown);
  };

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    // Nothing is sent there: storing a credential asks no provider. Without a stand-in a synthetic one is refused.
    api = await startApi(config, runner, 0, { mode: 'stand-in', origins: { openai: 'http://127.0.0.1:9' } });
    await api.database.query('truncate audit_log');
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
  });

  afterAll(async () => {
    await api.close();
  });

  it('names who did what to what for each kind of administrator action, and holds no password, key, prompt or message', async () => {
    const created = (await done('POST', '/admin/users', { email: 'nora@example.test' })) as { id: string; password: string };
    const nora = await TestUser.signInAs(api.url, 'nora@example.test', created.password);
    if (nora === undefined) throw new Error('The user could not sign in.');
    const chat = await nora.createChat();
    await readStream(await nora.send(chat.id, MESSAGE));
    const running = await nora.send(chat.id, 'hold');
    await until(() => runner.holding === 1);
    const turnId = (await nora.json<{ activeTurn: { id: string } }>('GET', `/chats/${chat.id}`)).activeTurn.id;

    await done('POST', `/admin/turns/${turnId}/stop`);
    await readStream(running);
    await done('PUT', `/admin/users/${created.id}/spend-limit`, { limitMicroUsd: 5 });
    const reset = (await done('POST', `/admin/users/${created.id}/password-reset`)) as { password: string };
    await done('POST', `/admin/users/${created.id}/sessions/revoke`);
    await done('PUT', `/admin/users/${created.id}/status`, { enabled: false });
    await done('PUT', `/admin/users/${created.id}/status`, { enabled: true });
    await done('PUT', '/admin/providers/openai/credential', { apiKey: PROVIDER_KEY });
    await done('DELETE', '/admin/providers/openai/credential');
    const prompt = (await done('POST', '/admin/prompts', { body: PROMPT, note: 'a note' })) as { version: number };
    await done('PUT', '/admin/prompts/active', { version: prompt.version });
    await done('PUT', '/admin/prompts/active', { version: null });
    await done('PUT', '/admin/access', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', enabled: false });
    await done('PUT', '/admin/access', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', enabled: true });
    await done('PUT', '/admin/limits', ((await done('GET', '/admin/limits')) as { bounds: unknown }).bounds);
    await done('POST', '/admin/emergency-stop');
    await done('PUT', '/admin/pause', { paused: false });

    const log = await records();
    const expected: ReadonlyArray<[action: string, target: string | null]> = [
      ['user_created', 'nora@example.test'],
      ['turn_stopped', turnId],
      ['user_spend_limit_changed', 'nora@example.test'],
      ['user_password_reset', 'nora@example.test'],
      ['user_sessions_revoked', 'nora@example.test'],
      ['user_disabled', 'nora@example.test'],
      ['user_enabled', 'nora@example.test'],
      ['provider_credential_revoked', 'openai'],
      ['prompt_version_created', String(prompt.version)],
      ['prompt_activated', String(prompt.version)],
      ['prompt_deactivated', null],
      ['limits_changed', null],
      ['emergency_stop', null],
      ['new_turns_paused', null],
      ['new_turns_resumed', null],
    ];
    for (const [action, target] of expected) {
      expect(log.filter((record) => record.action === action).map(({ actorEmail, target: about }) => [action, actorEmail, about])).toEqual([[action, ADMIN_EMAIL, target]]);
    }
    // Nothing an administrator did is missing: each change above left at least one record of theirs.
    expect(log.filter((record) => record.actorEmail === ADMIN_EMAIL).length).toBeGreaterThanOrEqual(expected.length + 3);

    // As stored, not only as shown.
    const stored = JSON.stringify((await api.database.query('select * from audit_log')).rows);
    for (const secret of [ADMIN_PASSWORD, created.password, reset.password, PROVIDER_KEY, PROMPT, MESSAGE, 'canary']) expect(stored).not.toContain(secret);
  });

  it('is read by administrators only, and no route changes it', async () => {
    const user = await TestUser.signIn(api.url);
    expect((await fetch(`${api.url}/api/admin/audit`)).status).toBe(401);
    const refused = await user.request('GET', '/admin/audit');
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([403, 'admin_required']);
    const [latest] = await records();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await admin.request(method, '/admin/audit')).status).toBe(404);
      expect((await admin.request(method, `/admin/audit/${String(latest?.id)}`)).status).toBe(404);
    }
  });

  it('keeps the address of a failed sign-in only when it names an account', async () => {
    const typed = 'canary-password-typed-as-address';
    const { body: unknown } = await failSignIn(typed);
    const { body: known } = await failSignIn(' Nora@Example.Test ');
    expect(unknown).toBe(known);
    const failed = (await records()).filter((record) => record.action === 'sign_in_failed').slice(0, 2);
    expect(failed.map(({ actorEmail, target, detail }) => ({ actorEmail, target, detail }))).toEqual([
      { actorEmail: null, target: 'nora@example.test', detail: null },
      { actorEmail: null, target: null, detail: { reason: 'unknown_address' } },
    ]);
    expect(JSON.stringify((await api.database.query('select * from audit_log')).rows)).not.toContain(typed);
    expect(api.logs.join('\n')).not.toContain(typed);
  });

  async function failSignIn(email: string): Promise<{ body: string }> {
    const response = await fetch(`${api.url}/api/session/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'canary wrong password' }),
    });
    expect(response.status).toBe(401);
    return { body: await response.text() };
  }
});
