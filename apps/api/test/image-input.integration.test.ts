import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSandboxService } from '../src/sandbox/opensandbox.service.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf } from './support/backend.js';
import { REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

const ANTHROPIC_CANARY = `canary-image-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-image-openai-${crypto.randomUUID()}`;
/** A whole, valid picture of one pixel. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * A picture attached to a message has to reach the model as a picture, not only as a file in the
 * workspace. What a model makes of it cannot be shown with a scripted provider; that the request
 * to the provider carries the picture itself can, and is, for each agent and provider protocol.
 */
describe('an attached picture reaches the model request (real agents, scripted provider)', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5' });
  const sandboxes = new OpenSandboxService(config);
  const provider = new ScriptedProvider();
  let api: TestApi;
  let user: TestUser;
  const chatIds: string[] = [];

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, { take: () => Promise.resolve(undefined) }));
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  const attach = async (chatId: string, name: string, mediaType: string, data: Uint8Array): Promise<string> => {
    const uploaded = await user.request('POST', `/chats/${chatId}/attachments`, undefined, { 'content-type': mediaType, 'x-file-name': encodeURIComponent(name) }, data);
    expect(uploaded.status).toBe(201);
    return ((await uploaded.json()) as { id: string }).id;
  };

  it.each([
    { name: 'Claude Code', agentId: 'claude-code', modelId: 'claude-sonnet-5-5', path: '/v1/messages', block: '"type":"image"' },
    { name: 'OpenCode with Anthropic', agentId: 'opencode', modelId: 'claude-sonnet-5-5', path: '/v1/messages', block: '"type":"image"' },
    { name: 'OpenCode with OpenAI', agentId: 'opencode', modelId: 'gpt-5.4-mini', path: '/v1/responses', block: '"type":"input_image"' },
    { name: 'Codex', agentId: 'codex', modelId: 'gpt-5.4-mini', path: '/v1/responses', block: '"type":"input_image"' },
  ])('$name: the picture is in the request, a text file is not', async ({ agentId, modelId, path, block }) => {
    const { id: chatId } = await user.createChat(agentId, modelId);
    chatIds.push(chatId);

    // A text file first: it is a file in the workspace and nothing else.
    const notes = await attach(chatId, 'notes.txt', 'text/plain', new TextEncoder().encode('the brief'));
    let before = provider.modelRequests().length;
    const plain = await user.request('POST', `/chats/${chatId}/turns`, { message: { id: crypto.randomUUID(), text: 'Read my notes.', attachmentIds: [notes] } });
    expect(textOf(await readStream(plain))).toBe(REPLY);
    const plainBodies = provider.modelRequests().slice(before).filter((request) => request.path === path).map((request) => request.body);
    expect(plainBodies.length).toBeGreaterThan(0);
    for (const body of plainBodies) {
      expect(body).not.toContain(block);
      expect(body).not.toContain(PNG_BASE64);
    }
    expect(plainBodies.at(-1)).toContain(`/workspace/.attachments/${notes.slice(0, 8)}-notes.txt`);

    // The picture: claimed as plain bytes on purpose, since its kind is read from the bytes.
    const picture = await attach(chatId, 'pixel.png', 'application/octet-stream', Buffer.from(PNG_BASE64, 'base64'));
    before = provider.modelRequests().length;
    const sent = await user.request('POST', `/chats/${chatId}/turns`, { message: { id: crypto.randomUUID(), text: 'What is in this picture?', attachmentIds: [picture] } });
    expect(textOf(await readStream(sent))).toBe(REPLY);
    const body = provider.modelRequests().slice(before).filter((request) => request.path === path).at(-1)?.body ?? '';
    expect(body).toContain(block);
    expect(body).toContain(PNG_BASE64);
    expect(body).toContain('image/png');
    expect(body).toContain('What is in this picture?');
    // And it is a file as well, for the agent's tools.
    expect(body).toContain(`/workspace/.attachments/${picture.slice(0, 8)}-pixel.png`);
  });
});
