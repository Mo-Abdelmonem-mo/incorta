import type { UIMessage, UIMessageChunk } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { countInSandbox, credentialRules, NO_POOL, previewText, sandboxes, sh } from './support/sandbox.js';
import {
  BUILD,
  BUILD_DONE,
  BUILD_FILE,
  BUILD_HTML,
  BUILD_SERVER,
  BUILD_THINKING,
  ScriptedProvider,
  STAND_INS,
} from './support/scripted-provider.js';

/**
 * The real API, the real harness and the real Claude Code CLI in a real sandbox: the CLI itself
 * runs the Write and Bash tools. Only the model is replaced, by a local script that plays a
 * thinking block and two tool calls, so nothing here calls Anthropic and nothing here is
 * evidence of a live provider integration.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;

interface ToolSchema {
  name: string;
  input_schema: { properties: Record<string, unknown>; required: string[] };
}
interface ModelRequest {
  tools?: ToolSchema[];
  messages: Array<{ role: string; content: unknown }>;
}
interface ToolResult {
  type: string;
  tool_use_id: string;
  is_error?: boolean;
}

const WRITE_CALL = 'toolu_scripted_build_write';
const SERVE_CALL = 'toolu_scripted_build_serve';

/** Paths in the agent's working directory, as the harness shows them: without that directory. What ran is unchanged. */
const shown = (text: string): string => text.replaceAll('/workspace/', '');

describe('Claude Code reasoning and tool calls through the harness, with a scripted provider', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let user: TestUser;
  let chatId = '';
  let chunks: UIMessageChunk[] = [];

  const sandboxOf = async (): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  /** Requests that offered tools: the agent's own turns, not the CLI's title request. */
  const agentRequests = (): ModelRequest[] =>
    provider
      .modelRequests()
      .map((request) => JSON.parse(request.body) as ModelRequest)
      .filter((request) => (request.tools?.length ?? 0) > 0);

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    // Deleting the chat destroys its sandbox.
    if (chatId !== '') await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  it('streams reasoning, both tool calls with their results, and the final text', async () => {
    chatId = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    chunks = await readStream(await user.send(chatId, `${BUILD} Build me a page.`));

    expect(chunks[0]).toMatchObject({ type: 'start' });
    expect(chunks.at(-1)).toEqual({ type: 'finish' });
    const types = chunks.map((chunk) => chunk.type);
    // Nothing was denied, failed or left waiting for an approval.
    expect(types.filter((type) => /error|approval|denied/.test(type))).toEqual([]);

    // Reasoning arrives as its own part, before the first tool call.
    expect(chunks.flatMap((chunk) => (chunk.type === 'reasoning-delta' ? [chunk.delta] : [])).join('')).toBe(BUILD_THINKING);
    expect(types.filter((type) => type === 'reasoning-start' || type === 'reasoning-end')).toEqual(['reasoning-start', 'reasoning-end']);
    expect(types.indexOf('reasoning-end')).toBeLessThan(types.indexOf('tool-input-start'));

    // Each tool call: input streamed, input complete, then the output the CLI produced.
    const toolChunks = chunks.flatMap((chunk) =>
      chunk.type === 'tool-input-start' || chunk.type === 'tool-input-delta' || chunk.type === 'tool-input-available' || chunk.type === 'tool-output-available'
        ? [`${chunk.type} ${chunk.toolCallId}`]
        : [],
    );
    expect(toolChunks).toEqual(
      [WRITE_CALL, SERVE_CALL].flatMap((id) => [
        `tool-input-start ${id}`,
        `tool-input-delta ${id}`,
        `tool-input-available ${id}`,
        `tool-output-available ${id}`,
      ]),
    );
    const inputs = chunks.filter((chunk) => chunk.type === 'tool-input-available');
    expect(inputs).toMatchObject([
      { toolName: 'write', input: { file_path: shown(BUILD_FILE), content: BUILD_HTML }, providerExecuted: true, providerMetadata: { 'claude-code': { nativeToolName: 'Write' } } },
      { toolName: 'bash', input: { command: shown(BUILD_SERVER) }, providerExecuted: true, providerMetadata: { 'claude-code': { nativeToolName: 'Bash' } } },
    ]);
    const outputs = chunks.filter((chunk) => chunk.type === 'tool-output-available');
    expect(outputs).toMatchObject([
      { toolCallId: WRITE_CALL, output: { type: 'create', filePath: shown(BUILD_FILE) } },
      { toolCallId: SERVE_CALL, output: { interrupted: false } },
    ]);

    expect(types.indexOf('text-start')).toBeGreaterThan(types.lastIndexOf('tool-output-available'));
    expect(textOf(chunks)).toBe(BUILD_DONE);
  });

  it('was driven by the tool schemas the CLI sent and by tool results it reported as successful', () => {
    const requests = agentRequests();
    // Thinking and Write, then Bash, then the final text: one request each.
    expect(requests).toHaveLength(3);
    // The agent was told where the preview port is and that nothing can be installed.
    expect(provider.modelRequests().find((request) => request.body.includes('"tools":[{'))?.body).toContain('serve it on 0.0.0.0:8080');
    const tools = new Map(requests[0]?.tools?.map((tool) => [tool.name, tool.input_schema]));
    expect(tools.get('Write')?.required).toEqual(['file_path', 'content']);
    expect(tools.get('Bash')?.required).toEqual(['command']);
    expect(Object.keys(tools.get('Bash')?.properties ?? {})).toEqual(expect.arrayContaining(['command', 'description', 'run_in_background']));

    const results = requests
      .at(-1)
      ?.messages.flatMap((message) => (Array.isArray(message.content) ? (message.content as ToolResult[]) : []))
      .filter((block) => block.type === 'tool_result');
    expect(results?.map((result) => result.tool_use_id)).toEqual([WRITE_CALL, SERVE_CALL]);
    expect(results?.filter((result) => result.is_error === true)).toEqual([]);
    // The CLI sent the thinking block back with its signature, as it would to the real API.
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('"signature":"c2NyaXB0ZWQtc2lnbmF0dXJl"');
    for (const call of provider.modelRequests()) expect([call.path, call.credential]).toEqual(['/v1/messages', ANTHROPIC_CANARY]);
  });

  it('left the file in the workspace and a server on the preview port that the API can reach', async () => {
    const session = await sandboxes.resume(await sandboxOf(), { allowedHosts: [] });
    try {
      expect(await session.readTextFile({ path: BUILD_FILE })).toBe(BUILD_HTML);
      expect(await sh(session, `stat -c %U ${BUILD_FILE}`)).toBe('node');

      let served = '';
      await until(async () => {
        served = await previewText(session.id).then(({ status, body }) => (status === 200 ? body : ''), () => '');
        return served !== '';
      }, 30_000);
      expect(served).toBe(BUILD_HTML);
    } finally {
      await session.close();
    }
  });

  it('saved the reasoning and both tool calls with the assistant message', async () => {
    const opened = await user.json<{ messages: UIMessage[]; activeTurn: unknown }>('GET', `/chats/${chatId}`);
    expect(opened.activeTurn).toBeNull();
    const parts = opened.messages.at(-1)?.parts.filter((part) => part.type !== 'step-start');
    expect(parts).toMatchObject([
      { type: 'reasoning', text: BUILD_THINKING, state: 'done' },
      { type: 'tool-write', toolCallId: WRITE_CALL, state: 'output-available', input: { file_path: shown(BUILD_FILE), content: BUILD_HTML }, output: { type: 'create' } },
      { type: 'tool-bash', toolCallId: SERVE_CALL, state: 'output-available', input: { command: shown(BUILD_SERVER) }, output: { interrupted: false } },
      { type: 'text', text: BUILD_DONE, state: 'done' },
    ]);
    expect(parts).toHaveLength(4);
    const turn = await api.database.query<Record<string, string | null>>('select * from turns where chat_id = $1', [chatId]);
    // Three scripted responses, each reporting 12 input and 7 output tokens.
    expect(turn.rows).toMatchObject([{ status: 'completed', input_tokens: '36', output_tokens: '21' }]);
  });

  it('never exposed the credential to the sandbox or the client, and withdrew it afterwards', async () => {
    const sandboxId = await sandboxOf();
    expect(await credentialRules(sandboxId)).toEqual({ credentials: [], bindings: [] });
    const session = await sandboxes.resume(sandboxId, { allowedHosts: [] });
    try {
      expect(await countInSandbox(session, ANTHROPIC_CANARY)).toBe('0');
    } finally {
      await session.close();
    }
    expect(JSON.stringify(chunks)).not.toContain(ANTHROPIC_CANARY);
    expect(await (await user.request('GET', `/chats/${chatId}`)).text()).not.toContain(ANTHROPIC_CANARY);
    expect(api.logs.join('\n')).not.toContain(ANTHROPIC_CANARY);
  });
});
