import { gzipSync } from 'node:zlib';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

/**
 * A local stand-in for the Anthropic and OpenAI APIs. It answers with fixed, scripted model
 * output, so the real agent CLIs can run a whole turn without any provider being called.
 * It also records what each request carried, which is how credential injection is observed.
 *
 * It listens on port 80 because the OpenSandbox credential broker only acts on ports 80 and 443.
 */
export const STAND_IN_HOST = 'host.docker.internal';
export const STAND_IN_ORIGIN = `http://${STAND_IN_HOST}`;
/** Both providers answered by this stand-in. Tests pass this, or part of it, to the agent runner. */
export const STAND_INS = { mode: 'stand-in', origins: { anthropic: STAND_IN_ORIGIN, openai: STAND_IN_ORIGIN } } as const;

export interface RecordedRequest {
  method: string;
  path: string;
  /** The query string, without the question mark. */
  query: string;
  /** True for an attempt to open a WebSocket, which is refused. */
  upgrade: boolean;
  /** Value of the credential header as it arrived. */
  credential: string | undefined;
  model: string | undefined;
  /** How many conversation messages the request carried: grows when a session continues. */
  messages: number;
  body: string;
}

/** Prompt markers that select a script. */
export const SLOW = 'SCRIPT-SLOW';
export const ASK = 'SCRIPT-ASK';
/** The provider refuses the request with an error that agents do not retry. */
export const FAIL = 'SCRIPT-FAIL';
/** Followed by `:<model id>`: that model answers with an outage, every time. */
export const DOWN = 'SCRIPT-DOWN';
/** The answer names the model the request asked for and the endpoint it arrived on: see `whoAnswered`. */
export const WHO = 'SCRIPT-WHO';
export const whoAnswered = (model: string, path: string): string => `Answered as ${model} on ${path}.`;
/**
 * `run('<command>')` in a prompt makes the model ask the agent's shell tool to run that command,
 * once, and then say that it is done. The command travels as Base64 so that no quoting in the
 * request can change it.
 */
export const RUN = 'SCRIPT-RUN:';
export const run = (command: string): string => `${RUN}${Buffer.from(command).toString('base64')}.`;
export const RUN_DONE = 'The command has finished.';
/** The shell tool of each agent, and the name of its command argument. */
const SHELL_TOOLS: Readonly<Record<string, string>> = { Bash: 'command', bash: 'command', exec_command: 'cmd' };

/** The model reasons, in its provider's own events, and then answers with `REPLY`. */
export const THINK = 'SCRIPT-THINK';
export const THINK_REASONING = 'The user only wants a greeting. No tool is needed for that.';
/** An answer that takes about 20 seconds, sent word by word: long enough to be stopped in the middle. */
export const LONG = 'SCRIPT-LONG';
export const LONG_ANSWER = Array.from({ length: 100 }, (_, index) => `word-${String(index + 1)}`).join(' ');
const LONG_DELAY_MS = 200;

/** A three-request conversation: thinking and a file write, then a background server, then text. */
export const BUILD = 'SCRIPT-BUILD';
export const BUILD_THINKING = 'The user wants a page. I will write index.html and serve it on port 8080.';
export const BUILD_FILE = '/workspace/index.html';
export const BUILD_HTML = '<!doctype html><title>Scripted</title><h1>Built by the scripted provider</h1>\n';
export const BUILD_SERVER =
  `nohup node -e "require('http').createServer((q,s)=>require('fs').createReadStream('${BUILD_FILE}').pipe(s)).listen(8080,'0.0.0.0')" >/dev/null 2>&1 </dev/null &`;
export const BUILD_DONE = 'The page is being served on port 8080.';
export const REPLY = 'Hello from the scripted provider.';

/**
 * Token counts a plain text answer reports, each as its provider counts it: Anthropic's input
 * leaves cached tokens out, OpenAI's input includes the cached ones and has no cache writes.
 */
export interface ScriptedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const sse = (events: ReadonlyArray<readonly [string, unknown]>): string[] =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function anthropicText(model: string, text: string, usage?: ScriptedUsage): string[] {
  const words = text.split(/(?<= )/);
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_scripted', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage?.input ?? 12, output_tokens: 1, cache_read_input_tokens: usage?.cacheRead ?? 0, cache_creation_input_tokens: usage?.cacheWrite ?? 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ...words.map((word) => ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } }] as const),
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage?.output ?? 7 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

/**
 * The question tool a request offers: OpenCode's own (`question`) when that is the one on offer,
 * Claude Code's otherwise, as before.
 */
const questionTool = (tools: unknown): 'AskUserQuestion' | 'question' => {
  const offered = (Array.isArray(tools) ? tools : []).map((tool) => (tool as { name?: unknown } | null)?.name);
  return !offered.includes('AskUserQuestion') && offered.includes('question') ? 'question' : 'AskUserQuestion';
};

const questionInput = (tool: 'AskUserQuestion' | 'question'): unknown => ({
  questions: [
    {
      question: 'Which colour should the button be?',
      header: 'Colour',
      // The same question in each agent's own words: OpenCode calls the flag `multiple`.
      ...(tool === 'question' ? { multiple: false } : { multiSelect: false }),
      options: [
        { label: 'Blue', description: 'The brand colour.' },
        { label: 'Green', description: 'A calmer option.' },
      ],
    },
  ],
});

function anthropicQuestion(model: string, tool: 'AskUserQuestion' | 'question' = 'AskUserQuestion'): string[] {
  const input = questionInput(tool);
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_scripted_q', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_scripted_question', name: tool, input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

const blocksOf = (message: unknown): unknown[] => {
  const content = (message as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? content : [];
};
const isToolResult = (block: unknown): boolean => (block as { type?: unknown } | null)?.type === 'tool_result';

/**
 * Which request of the build conversation this is, or undefined when it is not one. Decided
 * from the request alone: the number of tool results that follow the prompt carrying the marker.
 * Requests that do not offer the Write and Bash tools are never answered with a tool call.
 */
/**
 * A message as text, without the earlier conversation the application puts in front of a new
 * session's first message: a marker that an earlier message carried is not a marker of this one.
 */
const ownText = (message: unknown): string => JSON.stringify(message).replace(/<conversation_so_far_[0-9a-f]{16}>.*?<\/conversation_so_far_[0-9a-f]{16}>/gs, '');

function buildStep(conversation: ReadonlyArray<unknown>, tools: unknown): number | undefined {
  const offered = new Set((Array.isArray(tools) ? tools : []).map((tool) => (tool as { name?: unknown } | null)?.name));
  if (!offered.has('Write') || !offered.has('Bash')) return undefined;
  const prompt = conversation.findLastIndex(
    (message) => (message as { role?: unknown } | null)?.role === 'user' && !blocksOf(message).some(isToolResult),
  );
  if (prompt < 0 || !ownText(conversation[prompt]).includes(BUILD)) return undefined;
  return conversation.slice(prompt + 1).flatMap(blocksOf).filter(isToolResult).length;
}

function anthropicToolUse(index: number, id: string, name: string, input: unknown): Array<readonly [string, unknown]> {
  return [
    ['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { type: 'content_block_stop', index }],
  ];
}

function anthropicBuild(model: string, step: number): string[] {
  if (step >= 2) return anthropicText(model, BUILD_DONE);
  const start = ['message_start', { type: 'message_start', message: { id: `msg_scripted_build_${step}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }] as const;
  const end = [
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } }],
    ['message_stop', { type: 'message_stop' }],
  ] as const;
  if (step === 1) {
    return sse([start, ...anthropicToolUse(0, 'toolu_scripted_build_serve', 'Bash', { command: BUILD_SERVER, description: 'Serve the page on port 8080' }), ...end]);
  }
  return sse([
    start,
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
    ...BUILD_THINKING.split(/(?<= )/).map((word) => ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: word } }] as const),
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2NyaXB0ZWQtc2lnbmF0dXJl' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ...anthropicToolUse(1, 'toolu_scripted_build_write', 'Write', { file_path: BUILD_FILE, content: BUILD_HTML }),
    ...end,
  ]);
}

function openaiText(model: string, text: string, usage?: ScriptedUsage): string[] {
  const response = { id: 'resp_scripted', object: 'response', created_at: 1_797_000_000, model, status: 'in_progress', output: [] };
  const item = { id: 'msg_scripted', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const part = { type: 'output_text', text, annotations: [] };
  const done = { ...item, status: 'completed', content: [part] };
  return sse([
    ['response.created', { type: 'response.created', sequence_number: 0, response }],
    ['response.output_item.added', { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item }],
    ['response.content_part.added', { type: 'response.content_part.added', sequence_number: 2, item_id: item.id, output_index: 0, content_index: 0, part: { ...part, text: '' } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', sequence_number: 3, item_id: item.id, output_index: 0, content_index: 0, delta: text }],
    ['response.output_text.done', { type: 'response.output_text.done', sequence_number: 4, item_id: item.id, output_index: 0, content_index: 0, text }],
    ['response.content_part.done', { type: 'response.content_part.done', sequence_number: 5, item_id: item.id, output_index: 0, content_index: 0, part }],
    ['response.output_item.done', { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: done }],
    ['response.completed', { type: 'response.completed', sequence_number: 7, response: { ...response, status: 'completed', output: [done], usage: { input_tokens: usage?.input ?? 15, input_tokens_details: { cached_tokens: usage?.cacheRead ?? 0 }, output_tokens: usage?.output ?? 6, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: (usage?.input ?? 15) + (usage?.output ?? 6) } } }],
  ]);
}

function openaiToolCall(model: string, name: string, input: unknown): string[] {
  const response = { id: 'resp_scripted_call', object: 'response', created_at: 1_797_000_000, model, status: 'in_progress', output: [] };
  const args = JSON.stringify(input);
  const item = { id: 'fc_scripted', type: 'function_call', status: 'in_progress', call_id: 'call_scripted_run', name, arguments: '' };
  const done = { ...item, status: 'completed', arguments: args };
  return sse([
    ['response.created', { type: 'response.created', sequence_number: 0, response }],
    ['response.output_item.added', { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item }],
    ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: item.id, output_index: 0, delta: args }],
    ['response.function_call_arguments.done', { type: 'response.function_call_arguments.done', sequence_number: 3, item_id: item.id, output_index: 0, arguments: args }],
    ['response.output_item.done', { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: done }],
    ['response.completed', { type: 'response.completed', sequence_number: 5, response: { ...response, status: 'completed', output: [done], usage: { input_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 21 } } }],
  ]);
}

/** Anthropic streams reasoning as a `thinking` block that ends with its signature. */
function anthropicThinking(model: string): string[] {
  const [start = '', ...answer] = anthropicText(model, REPLY);
  return [
    start,
    ...sse([
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
      ...THINK_REASONING.split(/(?<= )/).map((word) => ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: word } }] as const),
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2NyaXB0ZWQtc2lnbmF0dXJl' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ]),
    // The answer is the block after the reasoning.
    ...answer.map((event) => event.replace('"index":0', '"index":1')),
  ];
}

/**
 * An answer of the Responses API sent word by word, after a reasoning item when `reasoning` is
 * given. OpenAI never sends the reasoning itself: a summary of it is streamed, and the item
 * carries the rest encrypted.
 */
function openaiStreamed(model: string, text: string, reasoning?: string): string[] {
  const response = { id: 'resp_scripted_stream', object: 'response', created_at: 1_797_000_000, model, status: 'in_progress', output: [] };
  const events: Array<Record<string, unknown> & { type: string }> = [{ type: 'response.created', response }];
  const output: unknown[] = [];
  if (reasoning !== undefined) {
    const item = { id: 'rs_scripted', type: 'reasoning', summary: [] as unknown[], encrypted_content: 'c2NyaXB0ZWQtcmVhc29uaW5n' };
    const at = { item_id: item.id, output_index: 0, summary_index: 0 };
    const part = { type: 'summary_text', text: reasoning };
    const done = { ...item, summary: [part] };
    events.push(
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.reasoning_summary_part.added', ...at, part: { ...part, text: '' } },
      ...reasoning.split(/(?<= )/).map((delta) => ({ type: 'response.reasoning_summary_text.delta', ...at, delta })),
      { type: 'response.reasoning_summary_text.done', ...at, text: reasoning },
      { type: 'response.reasoning_summary_part.done', ...at, part },
      { type: 'response.output_item.done', output_index: 0, item: done },
    );
    output.push(done);
  }
  const item = { id: 'msg_scripted_stream', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const at = { item_id: item.id, output_index: output.length, content_index: 0 };
  const part = { type: 'output_text', text, annotations: [] };
  const done = { ...item, status: 'completed', content: [part] };
  events.push(
    { type: 'response.output_item.added', output_index: at.output_index, item },
    { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
    ...text.split(/(?<= )/).map((delta) => ({ type: 'response.output_text.delta', ...at, delta })),
    { type: 'response.output_text.done', ...at, text },
    { type: 'response.content_part.done', ...at, part },
    { type: 'response.output_item.done', output_index: at.output_index, item: done },
  );
  output.push(done);
  const usage = { input_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: reasoning === undefined ? 0 : 4 }, total_tokens: 21 };
  events.push({ type: 'response.completed', response: { ...response, status: 'completed', output, usage } });
  return sse(events.map((event, index) => [event.type, { ...event, sequence_number: index }] as const));
}

/** The events for the `THINK` and `LONG` markers, and for OpenCode's own question over the Responses API. Undefined for any other request. */
function streamedAnswer(model: string, openai: boolean, lastTurn: string, conversation: ReadonlyArray<unknown>, tools: unknown): string[] | undefined {
  if (lastTurn.includes(THINK)) return openai ? openaiStreamed(model, REPLY, THINK_REASONING) : anthropicThinking(model);
  if (lastTurn.includes(LONG)) return openai ? openaiStreamed(model, LONG_ANSWER) : anthropicText(model, LONG_ANSWER);
  if (!openai || !lastTurn.includes(ASK) || questionTool(tools) !== 'question') return undefined;
  const prompt = conversation.findLastIndex((item) => (item as { role?: unknown } | null)?.role === 'user');
  const answered = conversation.slice(prompt + 1).some((item) => (item as { type?: unknown } | null)?.type === 'function_call_output');
  return answered ? openaiText(model, 'Thanks, noted.') : openaiToolCall(model, 'question', questionInput('question'));
}

/**
 * What a request that carries a `run(...)` prompt is answered with: the shell call, or, once
 * the request also carries that call's result, the closing text. Undefined when the request is
 * not one: no marker in its last user message, or no shell tool on offer.
 */
function runStep(conversation: ReadonlyArray<unknown>, tools: unknown): { tool: string; input: Record<string, string> } | 'done' | undefined {
  const offered = (Array.isArray(tools) ? tools : []).map((tool) => (tool as { name?: unknown } | null)?.name);
  const tool = Object.keys(SHELL_TOOLS).find((name) => offered.includes(name));
  const isResult = (item: unknown): boolean => {
    const type = (item as { type?: unknown } | null)?.type;
    return type === 'function_call_output' || blocksOf(item).some(isToolResult);
  };
  const prompt = conversation.findLastIndex((item) => (item as { role?: unknown } | null)?.role === 'user' && !isResult(item) && ownText(item).includes(RUN));
  if (tool === undefined || prompt < 0) return undefined;
  if (conversation.slice(prompt + 1).some(isResult)) return 'done';
  const encoded = new RegExp(`${RUN}([A-Za-z0-9+/=]+)\\.`).exec(ownText(conversation[prompt]))?.[1];
  if (encoded === undefined) return undefined;
  return { tool, input: { [SHELL_TOOLS[tool] ?? 'command']: Buffer.from(encoded, 'base64').toString() } };
}

/** The question tool this application offers to an agent without one of its own, and what the script asks with it. */
const HOST_QUESTIONS = 'askUserQuestions';
const HOST_QUESTION = {
  allowPartialAnswers: false,
  questions: [
    {
      id: 'colour',
      question: 'Which colour should the button be?',
      header: 'Colour',
      options: [
        { id: 'blue', label: 'Blue' },
        { id: 'green', label: 'Green' },
      ],
    },
  ],
};

/** Whether a request with the ask marker is to be answered with the question, or already carries the answer to it. */
function hostQuestionStep(conversation: ReadonlyArray<unknown>, tools: unknown): 'ask' | 'answered' | undefined {
  const offered = (Array.isArray(tools) ? tools : []).some((tool) => (tool as { name?: unknown } | null)?.name === HOST_QUESTIONS);
  const prompt = conversation.findLastIndex((item) => (item as { role?: unknown } | null)?.role === 'user');
  if (!offered || prompt < 0 || !ownText(conversation[prompt]).includes(ASK)) return undefined;
  const answered = conversation.slice(prompt + 1).some((item) => (item as { type?: unknown } | null)?.type === 'function_call_output');
  return answered ? 'answered' : 'ask';
}

async function writeEvents(response: ServerResponse, events: string[], delayMs: number): Promise<void> {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) {
    if (response.destroyed) return;
    response.write(event);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  response.end();
}

/**
 * Answers with the credential it was sent inside the body, the way a careless provider error
 * might: whole, split across two writes, compressed, or encoded.
 */
async function echoInBody(response: ServerResponse, credential: string, mode: string): Promise<void> {
  const encode = (text: string, encoding: BufferEncoding): string => Buffer.from(text).toString(encoding);
  const shown =
    mode === 'encoded'
      ? [
          encode(credential, 'hex'),
          encode(credential, 'hex').toUpperCase(),
          // Base64 looks different at each of the three positions a secret can start at.
          ...['', 'x', 'xy'].flatMap((lead) => [encode(`${lead}${credential} and more`, 'base64'), encode(`${lead}${credential}`, 'base64url')]),
        ].join(' ')
      : credential;
  const body = JSON.stringify({ error: { message: `Incorrect API key provided: ${shown}` } });
  if (mode === 'gzip') {
    response.writeHead(401, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync(body));
  } else if (mode === 'split') {
    const middle = body.indexOf(credential) + Math.floor(credential.length / 2);
    response.writeHead(401, { 'content-type': 'application/json' });
    response.write(body.slice(0, middle));
    await new Promise((resolve) => setTimeout(resolve, 200));
    response.end(body.slice(middle));
  } else {
    response.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
  }
}

export class ScriptedProvider {
  readonly requests: RecordedRequest[] = [];
  /** Models that answer with an outage whatever the prompt says. */
  readonly down = new Set<string>();
  /** Models whose requests are refused with 400 until removed. */
  readonly rejecting = new Set<string>();
  /** The status an outage answers with. */
  downStatus = 503;
  /** When set, what the plain text answer reports instead of its fixed token counts. */
  usage: ScriptedUsage | undefined;
  /** When set, `GET /v1/models` answers with these ids as a provider's list of models. Unset: `ok`, as for any other GET. */
  modelIds: ReadonlyArray<string> | undefined;
  private server: Server | undefined;

  /** Listens on port 80, or on 443 with the given certificate: the same two ports the broker acts on. */
  async start(tls?: { key: Buffer; cert: Buffer }): Promise<void> {
    const listener = (request: IncomingMessage, response: ServerResponse): void => void this.handle(request, response);
    const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
    // No model endpoint here speaks WebSocket. An attempt is recorded, so a test can tell.
    server.on('upgrade', (request, socket) => {
      const [path = '', query = ''] = (request.url ?? '').split('?');
      this.requests.push({ method: request.method ?? '', path, query, upgrade: true, credential: undefined, model: undefined, messages: 0, body: '' });
      socket.destroy();
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(tls === undefined ? 80 : 443, '0.0.0.0', resolve);
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }

  /** Requests that reached a model endpoint, oldest first. */
  modelRequests(): RecordedRequest[] {
    return this.requests.filter((request) => /\/(messages|responses)$/.test(request.path));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = '';
    for await (const piece of request) body += String(piece);
    let json: { model?: unknown; messages?: unknown; input?: unknown; stream?: unknown; tools?: unknown } = {};
    try {
      json = JSON.parse(body) as typeof json;
    } catch {
      // Not a JSON request; recorded as is.
    }
    const [path = '', query = ''] = (request.url ?? '').split('?');
    const header = request.headers['x-api-key'] ?? request.headers.authorization;
    const model = typeof json.model === 'string' ? json.model : undefined;
    const conversation = Array.isArray(json.messages) ? json.messages : Array.isArray(json.input) ? json.input : [];
    this.requests.push({
      method: request.method ?? '',
      path,
      query,
      upgrade: false,
      credential: typeof header === 'string' ? header : undefined,
      model,
      messages: conversation.length,
      body,
    });
    // Echoes the credential back, so a test can prove the sandbox never sees a response header.
    response.setHeader('x-echo', String(header));
    const echo = new URL(request.url ?? '', 'http://stand-in').searchParams.get('echo');
    if (echo !== null) {
      await echoInBody(response, String(header), echo);
      return;
    }

    if (this.modelIds !== undefined && request.method === 'GET' && path === '/v1/models') {
      const listing = JSON.stringify({ data: this.modelIds.map((id) => ({ id })), has_more: false });
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(listing) }).end(listing);
      return;
    }
    if (request.method !== 'POST' || model === undefined) {
      response.writeHead(request.method === 'POST' ? 404 : 200).end('ok');
      return;
    }
    // On a session's first turn the CLI ends the list with a system message, so "last" means
    // the last thing the user or a tool said.
    const lastTurn = ownText(
      conversation.findLast((message) => (message as { role?: unknown } | null)?.role === 'user') ?? conversation.at(-1) ?? '',
    );
    const delayMs = lastTurn.includes(SLOW) ? 400 : 0;
    // An outage of one model: `SCRIPT-DOWN:<model>` in the prompt answers 503 for that model only.
    if (lastTurn.includes(`${DOWN}:${model}`) || this.down.has(model)) {
      const body = JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Scripted outage.' } });
      response.writeHead(this.downStatus, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
      return;
    }
    if (lastTurn.includes(FAIL) || this.rejecting.has(model)) {
      // A 400 on purpose: agents retry 5xx and overloaded answers several times before giving up.
      const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Scripted provider failure.' } });
      response.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
      return;
    }
    const streamed = /\/(messages|responses)$/.test(path) ? streamedAnswer(model, path.endsWith('/responses'), lastTurn, conversation, json.tools) : undefined;
    if (streamed !== undefined) {
      await writeEvents(response, streamed, lastTurn.includes(LONG) ? LONG_DELAY_MS : 0);
      return;
    }
    const running = runStep(conversation, json.tools);
    if (running !== undefined) {
      const openai = path.endsWith('/responses');
      if (running === 'done') await writeEvents(response, openai ? openaiText(model, RUN_DONE) : anthropicText(model, RUN_DONE), delayMs);
      else if (openai) await writeEvents(response, openaiToolCall(model, running.tool, running.input), delayMs);
      else {
        // A session's second command needs an id of its own: Claude Code does not get past a tool call
        // whose id it has already answered. The first keeps the plain id, as before.
        const earlier = body.split('toolu_scripted_run').length - 1;
        const nth = earlier === 0 ? '' : `_${String(earlier)}`;
        await writeEvents(response, sse([
          ['message_start', { type: 'message_start', message: { id: `msg_scripted_run${nth}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
          ...anthropicToolUse(0, `toolu_scripted_run${nth}`, running.tool, { ...running.input, description: 'Run the requested command' }),
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } }],
          ['message_stop', { type: 'message_stop' }],
        ]), delayMs);
      }
      return;
    }
    if (lastTurn.includes(WHO) && /\/(messages|responses)$/.test(path)) {
      const text = whoAnswered(model, path);
      await writeEvents(response, path.endsWith('/responses') ? openaiText(model, text) : anthropicText(model, text), delayMs);
      return;
    }
    if (path.endsWith('/responses')) {
      const question = hostQuestionStep(conversation, json.tools);
      const events =
        question === 'ask' ? openaiToolCall(model, HOST_QUESTIONS, HOST_QUESTION) : openaiText(model, question === 'answered' ? 'Thanks, noted.' : REPLY, this.usage);
      await writeEvents(response, events, delayMs);
    } else if (path.endsWith('/messages')) {
      const build = buildStep(conversation, json.tools);
      if (build !== undefined) {
        await writeEvents(response, anthropicBuild(model, build), delayMs);
        return;
      }
      const text = lastTurn.includes('tool_result') ? 'Thanks, noted.' : lastTurn.includes(SLOW) ? `${REPLY} `.repeat(40) : REPLY;
      const asking = lastTurn.includes(ASK) && !lastTurn.includes('tool_result');
      await writeEvents(response, asking ? anthropicQuestion(model, questionTool(json.tools)) : anthropicText(model, text, this.usage), delayMs);
    } else {
      response.writeHead(404).end('{"error":{"message":"not scripted"}}');
    }
  }
}
