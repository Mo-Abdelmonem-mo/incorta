import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { SettingsService } from '../src/settings/settings.service.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'canary admin password';

const config = testConfig();
const runner = new ScriptedRunner();
let api: TestApi;

beforeAll(async () => {
  await resetTestData(config);
  api = await startApi(config, runner);
  await api.database.query('truncate audit_log');
  await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
});

afterAll(async () => {
  await api.close();
});

it('counts a turn that was being admitted when the emergency stop came, beside the ones that were running', async () => {
  const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
  if (admin === undefined) throw new Error('The administrator could not sign in.');
  const user = await TestUser.signIn(api.url);
  const [running, starting] = [await user.createChat(), await user.createChat()];
  const runningStream = await user.send(running.id, 'hold');
  await until(() => runner.holding === 1);

  const settings = api.app.get(SettingsService);
  const read = settings.read.bind(settings);
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  // The pause cannot be saved, so nothing makes the stop wait for the admission before it looks for running turns.
  vi.spyOn(settings, 'setPaused').mockRejectedValueOnce(new Error('the database is away'));
  vi.spyOn(settings, 'read').mockImplementationOnce(async (client) => {
    entered.resolve(undefined);
    await gate.promise;
    return read(client);
  });
  const sending = user.send(starting.id, 'hold');
  await entered.promise;
  const stopping = admin.request('POST', '/admin/emergency-stop');
  // The running turn has been ended by the time the other one is let through.
  expect((await readStream(runningStream)).at(-1)?.type).toBe('abort');
  gate.resolve(undefined);

  const stopped = await stopping;
  expect([stopped.status, ((await stopped.json()) as { message: string }).message]).toEqual([503, expect.stringMatching(/^2 running turn/)]);
  expect((await readStream(await sending)).at(-1)?.type).toBe('abort');
  const audit = await api.database.query(`select detail from audit_log where action = 'emergency_stop'`);
  expect(audit.rows).toEqual([{ detail: { stopped: 2, paused: false } }]);
  expect(runner.holding).toBe(1);
});
