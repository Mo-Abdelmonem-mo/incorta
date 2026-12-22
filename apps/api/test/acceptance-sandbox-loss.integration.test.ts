import type { UIMessage } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/database/database.js';
import { SandboxLifecycle } from '../src/sandbox/sandbox-lifecycle.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, killSandboxContainers, NO_POOL, sandboxContainers, sandboxes, sh } from './support/sandbox.js';
import { REPLY, run as runCommand, RUN_DONE, ScriptedProvider, SLOW, STAND_INS } from './support/scripted-provider.js';

/**
 * A chat's sandbox dies without anyone asking: its two containers are removed with Docker,
 * behind the back of the sandbox server and the API, between two turns and in the middle of
 * one. What the API then reports, and whether the next message gets the chat going again, is
 * read from the API. Real sandboxes and the real Claude Code; the provider is the local script.
 *
 * `agent-turn.integration.test.ts` removes a sandbox through the sandbox server, which then
 * answers "not found"; here the server is not told.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
/** Long enough that a turn which ends earlier was ended by the loss, not by its deadline. */
const MAX_TURN_SECONDS = 100;
/** A turn that lost its sandbox has to be over well inside its deadline. */
const NOTICED_WITHIN_MS = 60_000;

interface View {
  status: string;
  lifecycle: { state: string; savedAt: string | null; error: string | null };
}
interface Turn {
  id: string;
  status: string;
  errorCode: string | null;
  chargedMicroUsd: number | null;
  finishedAt: string | null;
}
interface Opened {
  messages: UIMessage[];
  activeTurn: { id: string; status: string } | null;
}
const messageText = (message: UIMessage | undefined): string => (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

describe('a chat whose sandbox was killed underneath it', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, IDLE_SANDBOX_SECONDS: '0', MAX_TURN_SECONDS: String(MAX_TURN_SECONDS) });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let user: TestUser;
  const chats: string[] = [];
  const killed: string[] = [];

  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  const inSandbox = async (sandboxId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(sandboxId);
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };
  const turns = (chatId: string): Promise<Turn[]> => user.json<Turn[]>('GET', `/chats/${chatId}/turns`);
  const view = (chatId: string): Promise<View> => user.json<View>('GET', `/chats/${chatId}/sandbox`);
  const newChat = async (): Promise<string> => {
    const { id } = await user.createChat('claude-code', 'claude-sonnet-5-5');
    chats.push(id);
    return id;
  };
  /** One turn to its end, however it ends. */
  const say = async (chatId: string, text: string): Promise<{ text: string; turn: Turn | undefined; body: string; tookMs: number }> => {
    const before = provider.modelRequests().length;
    const began = Date.now();
    const response = await user.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const reply = textOf(await readStream(response));
    await until(async () => !['running', 'awaiting_answer'].includes((await turns(chatId)).at(-1)?.status ?? ''), 30_000);
    return { text: reply, turn: (await turns(chatId)).at(-1), body: provider.modelRequests().slice(before).at(-1)?.body ?? '', tookMs: Date.now() - began };
  };
  const kill = async (sandboxId: string): Promise<void> => {
    killed.push(sandboxId);
    await killSandboxContainers(sandboxId);
    expect(await sandboxContainers(sandboxId)).toEqual([]);
  };

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    for (const chatId of chats) await user.request('DELETE', `/chats/${chatId}`);
    // Whatever record the sandbox server still keeps of a sandbox whose containers this file removed.
    for (const sandboxId of killed) await sandboxes.destroy(sandboxId).catch(() => undefined);
    await api.close();
    await provider.stop();
  });

  it('between two turns, with nothing saved: the status stops saying ready, and the next message starts a new sandbox with the conversation and without the files', async () => {
    const chat = await newChat();
    expect((await say(chat, `First question mu-61. ${runCommand('echo only-in-the-sandbox > /workspace/note.txt')}`)).text).toBe(RUN_DONE);
    const lost = await sandboxOf(chat);
    expect(await view(chat)).toMatchObject({ status: 'ready' });

    await kill(lost);
    const seen = await view(chat);
    console.log(`[sandbox-loss] between turns, nothing saved: status endpoint says ${JSON.stringify(seen)}`);
    expect(['none', 'error']).toContain(seen.status);

    const next = await say(chat, 'Second question nu-72.');
    console.log(`[sandbox-loss] between turns, nothing saved: next turn ${JSON.stringify({ status: next.turn?.status, errorCode: next.turn?.errorCode, tookMs: next.tookMs })}`);
    expect([next.turn?.status, next.turn?.errorCode, next.text]).toEqual(['completed', null, REPLY]);
    const fresh = await sandboxOf(chat);
    expect(fresh).not.toBe(lost);
    expect(await sandboxContainers(fresh)).toHaveLength(2);
    // Nothing was saved, so nothing comes back: the product documents this loss.
    expect(await inSandbox(fresh, "find /workspace -mindepth 1 | wc -l; find /workspace -name note.txt | wc -l")).toBe('0\n0');
    // The conversation is in the database, and the new agent session is told it.
    expect(next.body).toContain('First question mu-61.');
    expect(await view(chat)).toMatchObject({ status: 'ready', lifecycle: { state: 'running' } });
  });

  it('between two turns, with a saved copy: the next message brings the saved files back', async () => {
    const chat = await newChat();
    await say(chat, `First question xi-83. ${runCommand('mkdir -p /workspace/app && echo saved-state > /workspace/app/data.txt')}`);
    const lost = await sandboxOf(chat);
    await api.app.get(SandboxLifecycle).save(chat, 'manual');
    await inSandbox(lost, 'echo after-the-save > /workspace/app/data.txt');

    await kill(lost);
    const seen = await view(chat);
    console.log(`[sandbox-loss] between turns, saved copy: status endpoint says ${JSON.stringify(seen)}`);
    expect(['none', 'error']).toContain(seen.status);

    const next = await say(chat, 'Second question omicron-94.');
    console.log(`[sandbox-loss] between turns, saved copy: next turn ${JSON.stringify({ status: next.turn?.status, errorCode: next.turn?.errorCode, tookMs: next.tookMs })}`);
    // The script answers so when the earlier command and its result are in the agent's own history: its session came back with the files.
    expect([next.turn?.status, next.turn?.errorCode, next.text]).toEqual(['completed', null, RUN_DONE]);
    const fresh = await sandboxOf(chat);
    expect(fresh).not.toBe(lost);
    expect(await inSandbox(fresh, 'cat /workspace/app/data.txt')).toBe('saved-state');
    expect(next.body).toContain('First question xi-83.');
  });

  it('in the middle of a turn: the turn ends by itself with what it had, holds nothing afterwards, and the next message recovers', async () => {
    const chat = await newChat();
    await say(chat, 'First question pi-15.');
    const lost = await sandboxOf(chat);

    const stream = await user.send(chat, `${SLOW} Tell me a long story.`);
    const turnId = stream.headers.get('x-turn-id') ?? '';
    const reading = readStream(stream);
    await until(async () => messageText((await user.json<Opened>('GET', `/chats/${chat}`)).messages.at(-1)).includes('Hello'), 60_000);
    const killedAt = Date.now();
    await kill(lost);

    // No hang: the turn is over long before its deadline could have ended it.
    await until(async () => !['running', 'awaiting_answer'].includes((await turns(chat)).find((turn) => turn.id === turnId)?.status ?? ''), NOTICED_WITHIN_MS);
    const noticedMs = Date.now() - killedAt;
    const chunks = await reading;
    const turn = (await turns(chat)).find((candidate) => candidate.id === turnId);
    console.log(`[sandbox-loss] mid-turn: ${JSON.stringify({ status: turn?.status, errorCode: turn?.errorCode, noticedMs, lastChunk: chunks.at(-1), chargedMicroUsd: turn?.chargedMicroUsd })}`);
    expect(turn?.status).toBe('failed');
    expect(turn?.errorCode).not.toBe('deadline_exceeded');
    expect(noticedMs).toBeLessThan(NOTICED_WITHIN_MS);
    expect(chunks.at(-1)).toMatchObject({ type: 'error' });

    // The partial answer is kept, and the chat is not left holding a running turn.
    const partial = textOf(chunks);
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(`${REPLY} `.repeat(40).length);
    const opened = await user.json<Opened>('GET', `/chats/${chat}`);
    expect(messageText(opened.messages.at(-1))).toBe(partial);
    expect(opened.activeTurn).toBeNull();
    // The reservation became a charge: nothing is held open against the limit.
    expect(turn?.chargedMicroUsd).toBe(config.turns.reservationMicroUsd);
    const held = await api.database.query(`select 1 from turns where chat_id = $1 and (status in ('running', 'awaiting_answer') or charged_microusd is null)`, [chat]);
    expect(held.rowCount).toBe(0);
    // The credential rule lived in the sidecar that was removed with the sandbox: there is nothing left to hold one.
    expect(await sandboxContainers(lost)).toEqual([]);
    const seen = await view(chat);
    console.log(`[sandbox-loss] mid-turn: status endpoint says ${JSON.stringify(seen)}`);
    expect(['none', 'error']).toContain(seen.status);

    // No further model request arrives for the dead turn.
    const settled = provider.modelRequests().length;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(provider.modelRequests().length).toBe(settled);

    const next = await say(chat, 'Third question rho-26.');
    console.log(`[sandbox-loss] mid-turn: next turn ${JSON.stringify({ status: next.turn?.status, errorCode: next.turn?.errorCode, tookMs: next.tookMs })}`);
    expect([next.turn?.status, next.turn?.errorCode, next.text]).toEqual(['completed', null, REPLY]);
    expect(await sandboxOf(chat)).not.toBe(lost);
    expect(next.body).toContain('First question pi-15.');
  });
});
