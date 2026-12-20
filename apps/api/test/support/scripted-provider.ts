import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A local stand-in for the Anthropic and OpenAI APIs. It answers with fixed, scripted model
 * output, so the real agent CLIs can run a whole turn without any provider being called.
 * It also records what each request carried, which is how credential injection is observed.
 *
 * It listens on port 80 because the OpenSandbox credential broker only acts on ports 80 and 443.
 */
export const STAND_IN_HOST = 'host.docker.internal';
export const STAND_IN_ORIGIN = `http://${STAND_IN_HOST}`;

export interface RecordedRequest {
  method: string;
  path: string;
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
export const REPLY = 'Hello from the scripted provider.';

const sse = (events: ReadonlyArray<readonly [string, unknown]>): string[] =>
  events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function anthropicText(model: string, text: string): string[] {
  const words = text.split(/(?<= )/);
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_scripted', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ...words.map((word) => ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } }] as const),
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

function anthropicQuestion(model: string): string[] {
  const input = {
    questions: [
      {
        question: 'Which colour should the button be?',
        header: 'Colour',
        multiSelect: false,
        options: [
          { label: 'Blue', description: 'The brand colour.' },
          { label: 'Green', description: 'A calmer option.' },
        ],
      },
    ],
  };
  return sse([
    ['message_start', { type: 'message_start', message: { id: 'msg_scripted_q', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_scripted_question', name: 'AskUserQuestion', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

function openaiText(model: string, text: string): string[] {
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
    ['response.completed', { type: 'response.completed', sequence_number: 7, response: { ...response, status: 'completed', output: [done], usage: { input_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 21 } } }],
  ]);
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

export class ScriptedProvider {
  readonly requests: RecordedRequest[] = [];
  private server: Server | undefined;

  async start(): Promise<void> {
    const server = createServer((request, response) => void this.handle(request, response));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(80, '0.0.0.0', resolve);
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
    let json: { model?: unknown; messages?: unknown; input?: unknown; stream?: unknown } = {};
    try {
      json = JSON.parse(body) as typeof json;
    } catch {
      // Not a JSON request; recorded as is.
    }
    const path = (request.url ?? '').split('?')[0] ?? '';
    const header = request.headers['x-api-key'] ?? request.headers.authorization;
    const model = typeof json.model === 'string' ? json.model : undefined;
    const conversation = Array.isArray(json.messages) ? json.messages : Array.isArray(json.input) ? json.input : [];
    this.requests.push({
      method: request.method ?? '',
      path,
      credential: typeof header === 'string' ? header : undefined,
      model,
      messages: conversation.length,
      body,
    });
    // Echoes the credential back, so a test can prove the sandbox never sees a response header.
    response.setHeader('x-echo', String(header));

    if (request.method !== 'POST' || model === undefined) {
      response.writeHead(request.method === 'POST' ? 404 : 200).end('ok');
      return;
    }
    const lastTurn = JSON.stringify(conversation.at(-1) ?? '');
    const delayMs = lastTurn.includes(SLOW) ? 400 : 0;
    if (path.endsWith('/responses')) {
      await writeEvents(response, openaiText(model, REPLY), delayMs);
    } else if (path.endsWith('/messages')) {
      const text = lastTurn.includes('tool_result') ? 'Thanks, noted.' : lastTurn.includes(SLOW) ? `${REPLY} `.repeat(40) : REPLY;
      const asking = lastTurn.includes(ASK) && !lastTurn.includes('tool_result');
      await writeEvents(response, asking ? anthropicQuestion(model) : anthropicText(model, text), delayMs);
    } else {
      response.writeHead(404).end('{"error":{"message":"not scripted"}}');
    }
  }
}
