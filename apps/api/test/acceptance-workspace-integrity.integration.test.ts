import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, FIXTURE_COMMAND, FIXTURE_OUTSIDE, LISTING_COMMAND, NO_POOL, sandboxContainers, sandboxes, sh } from './support/sandbox.js';
import { run as runCommand, RUN_DONE, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * A workspace one agent wrote, read by the next: after the user changes the agent, after a
 * change of provider, and after the sandbox was stopped and its files restored. The files are
 * written and read back by the agents' own shell tools, in real sandboxes; the model provider
 * is the local script.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'integrity-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const BLOB = 'src/deep/er/blob.bin';
/** Written by the first agent where it happens to be working, without naming a directory. */
const UNPLACED = 'made-where-the-agent-works';
/**
 * What each later agent is asked to run. It first looks, without naming a directory, for the
 * file the first agent made that way; then it reads the large file and the oddly named one, and
 * runs the script.
 */
const READ_BACK = `echo "here=$(cat unplaced.txt 2>/dev/null || echo not-here) in=$(pwd)"; cd /workspace && sha256sum ${BLOB} "naïve-文件-✓.txt" && ./run.sh by-the-agent`;

interface Turn {
  status: string;
  agentId: string;
  modelId: string;
}

describe('a workspace is the same bytes for the next agent and after a restore', () => {
  // Idle stops are off: here the sandbox changes only when the test asks for it.
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5', IDLE_SANDBOX_SECONDS: '0' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let chat = '';
  let listing = '';
  let blobHash = '';
  /** What each later agent's own shell printed, as it went on to the model. */
  const readBacks: Array<{ agent: string; result: string }> = [];

  const sandboxOf = async (): Promise<string> =>
    (await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats where id = $1', [chat])).rows[0]?.sandbox_id ?? '';
  const inSandbox = async (sandboxId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(sandboxId);
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };
  const lastTurn = async (): Promise<Turn | undefined> => (await user.json<Turn[]>('GET', `/chats/${chat}/turns`)).at(-1);
  /** One turn in which the agent runs a command with its own shell tool. Returns the model requests it caused. */
  const agentRuns = async (command: string): Promise<{ text: string; bodies: string[] }> => {
    const before = provider.modelRequests().length;
    const response = await user.send(chat, `Do this. ${runCommand(command)}`);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const text = textOf(await readStream(response));
    await until(async () => (await lastTurn())?.status !== 'running', 30_000);
    return { text, bodies: provider.modelRequests().slice(before).map((request) => request.body) };
  };
  /** What must hold in whichever sandbox the chat has now. */
  const expectSameWorkspace = async (sandboxId: string, readBack: string[]): Promise<void> => {
    expect(await inSandbox(sandboxId, LISTING_COMMAND)).toBe(listing);
    // The agent's own tool read the same bytes: its result, as sent on to the model, names the hash and the script's output.
    const result = readBack.at(-1) ?? '';
    expect(result).toContain(blobHash);
    expect(result).toContain('ran-by-the-agent');
    // A link is carried as a name. What it names outside the workspace is not carried, and nothing was written through it.
    expect(await inSandbox(sandboxId, `readlink /workspace/escape; readlink /workspace/interpreter; ls ${FIXTURE_OUTSIDE} 2>/dev/null | wc -l; cat /workspace/escape 2>/dev/null | wc -c`)).toBe(
      `${FIXTURE_OUTSIDE}\n/usr/bin/python3\n0\n0`,
    );
  };

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    if (chat !== '') await user.request('DELETE', `/chats/${chat}`);
    await api.close();
    await provider.stop();
  });

  it('is written by Claude Code and read unchanged by OpenCode, then by Codex on the other provider', async () => {
    chat = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    expect((await agentRuns(`printf ${UNPLACED} > unplaced.txt && ${FIXTURE_COMMAND}`)).text).toBe(RUN_DONE);
    const first = await sandboxOf();
    listing = await inSandbox(first, LISTING_COMMAND);
    expect(listing).toMatch(/unplaced\.txt$/m);
    blobHash = await inSandbox(first, `sha256sum /workspace/${BLOB} | cut -d' ' -f1`);
    expect(blobHash).toMatch(/^[0-9a-f]{64}$/);
    // What the fixture is meant to hold is really there before anything is compared with it.
    for (const expected of [/^f 750 \d+ {2}\.\/run\.sh$/m, /^d \d+ \d+ {2}\.\/empty-dir\/inner-empty$/m, /^f \d+ 3145728 {2}\.\/src\/deep\/er\/blob\.bin$/m, /^l \d+ \d+ \/usr\/bin\/python3 \.\/interpreter$/m, /naïve-文件-✓\.txt$/m, /^links=2 \.\/hard\.ts$/m, /a-file-with-a-long-name-0123456789\.txt$/m]) {
      expect(listing).toMatch(expected);
    }
    expect(await inSandbox(first, `cat ${FIXTURE_OUTSIDE}`)).toBe('outside');

    expect((await user.request('PATCH', `/chats/${chat}`, { agentId: 'opencode', modelId: 'claude-haiku-5-5' })).status).toBe(200);
    const byOpenCode = await agentRuns(READ_BACK);
    expect([byOpenCode.text, (await lastTurn())?.agentId]).toEqual([RUN_DONE, 'opencode']);
    const second = await sandboxOf();
    expect(second).not.toBe(first);
    expect(await sandboxContainers(first)).toEqual([]);
    readBacks.push({ agent: 'opencode', result: byOpenCode.bodies.at(-1) ?? '' });
    await expectSameWorkspace(second, byOpenCode.bodies);

    expect((await user.request('PATCH', `/chats/${chat}`, { agentId: 'codex', modelId: 'gpt-5.4-mini' })).status).toBe(200);
    const byCodex = await agentRuns(READ_BACK);
    expect([byCodex.text, (await lastTurn())?.agentId]).toEqual([RUN_DONE, 'codex']);
    const third = await sandboxOf();
    expect(third).not.toBe(second);
    expect(await sandboxContainers(second)).toEqual([]);
    readBacks.push({ agent: 'codex', result: byCodex.bodies.at(-1) ?? '' });
    await expectSameWorkspace(third, byCodex.bodies);
  });

  it('is the same again after the sandbox was saved, removed and restored', async () => {
    const stopped = await sandboxOf();
    expect((await admin.request('POST', `/admin/sandboxes/${chat}/stop`)).status).toBe(200);
    expect(await sandboxContainers(stopped)).toEqual([]);
    expect(await sandboxOf()).toBe('');

    const afterRestore = await agentRuns(READ_BACK);
    expect([afterRestore.text, (await lastTurn())?.status]).toEqual([RUN_DONE, 'completed']);
    const restored = await sandboxOf();
    expect(restored).not.toBe(stopped);
    readBacks.push({ agent: 'codex after the restore', result: afterRestore.bodies.at(-1) ?? '' });
    await expectSameWorkspace(restored, afterRestore.bodies);
  });

  it('puts the next agent where the last one worked: a file made without naming a directory is found without naming one', () => {
    expect(readBacks.map(({ agent }) => agent)).toEqual(['opencode', 'codex', 'codex after the restore']);
    for (const { agent, result } of readBacks) {
      const said = /here=(\S+) in=(\S+)/.exec(result);
      expect([agent, said?.[1]]).toEqual([agent, UNPLACED]);
    }
  });
});
