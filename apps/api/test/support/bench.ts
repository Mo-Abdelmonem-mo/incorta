import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect } from 'vitest';
import type { OpenSandboxSession } from '../../src/sandbox/opensandbox-session.js';
import { OpenSandboxService } from '../../src/sandbox/opensandbox.service.js';
import { SandboxPool } from '../../src/sandbox/sandbox-pool.js';
import { SnapshotStore } from '../../src/sandbox/snapshot-store.js';
import { HarnessAgentRunner } from '../../src/turns/harness-agent-runner.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './backend.js';
import { sandboxes, sh } from './sandbox.js';
import { REPLY, type ScriptedProvider, STAND_INS } from './scripted-provider.js';

/**
 * What the benchmark files share: one way to run and time a turn, one way to summarise, and one
 * record. THE MODEL PROVIDER IS A LOCAL SCRIPT that answers at once, so nothing measured with
 * this is a time to a real model's first token.
 */
export const SAMPLES = Number(process.env['BENCH_SAMPLES'] ?? '5');
export const POOL_SIZE = 2;
export const AGENTS = [
  { name: 'Claude Code', agentId: 'claude-code', modelId: 'claude-sonnet-5-5' },
  { name: 'OpenCode', agentId: 'opencode', modelId: 'claude-sonnet-5-5' },
  { name: 'Codex', agentId: 'codex', modelId: 'gpt-5.4-mini' },
] as const;
/** The agents to time one by one: all of them, or those named in `BENCH_AGENTS` (ids, separated by commas). */
export const MEASURED = AGENTS.filter(({ agentId }) => (process.env['BENCH_AGENTS'] ?? agentId).split(',').includes(agentId));
export type Agent = { name: string; agentId: string; modelId: string };

/** One call to a sandbox, to the pool or to object storage, on this process's monotonic clock. */
export interface Call {
  call: string;
  detail: string;
  startMs: number;
  tookMs: number;
}

/** A request as the scripted provider received it: when, and enough to tell what it was for. */
export interface ProviderRequest {
  atMs: number;
  path: string;
  model: string | undefined;
  /** Conversation messages it carried. */
  messages: number;
  /** The most output it asked for, when it said. */
  maxTokens: number | undefined;
  /** Tools it offered the model. */
  tools: number;
}

export interface Sample {
  /** Client clock: request sent to response headers received. */
  headersMs: number;
  /** Client clock: request sent to the first text of the answer. */
  firstTextMs: number;
  totalMs: number;
  /** Client clock: request sent to the agent's first model request reaching the scripted provider. Absent for turns that ran side by side. */
  modelRequestMs?: number;
  /** Every request the scripted provider received during the turn, in milliseconds after the turn's request was sent. */
  providerRequests?: ProviderRequest[];
  /** Server clock, monotonic, from the start of the turn's work. */
  phases: Record<string, number>;
  sandboxReadyMs: number;
  pooled: boolean | null;
  created: boolean;
  /** What the turn asked of sandboxes, the pool and object storage. Empty for turns that ran side by side. */
  calls: Call[];
}

export interface Summary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
}

export function summarize(values: number[]): Summary | null {
  if (values.length === 0) return null;
  const sorted = values.map((value) => Math.round(value)).sort((a, b) => a - b);
  // Nearest rank: with few samples the 95th percentile is simply the largest.
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return { n: sorted.length, min: sorted[0] ?? 0, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
}

/** Time spent between consecutive marks, which is what one step cost. */
function steps(samples: Sample[]): Record<string, Summary | null> {
  // `first_event` is left out: the turn's opening frame is sent before any of this starts.
  const order = ['sandbox_ready', 'agent_session', 'prompt_ready', 'stream_open', 'first_output'];
  const out: Record<string, Summary | null> = {};
  let previous: string | undefined;
  for (const phase of order) {
    const from = previous;
    out[from === undefined ? `start -> ${phase}` : `${from} -> ${phase}`] = summarize(
      samples.flatMap((sample) => {
        const end = sample.phases[phase];
        const start = from === undefined ? 0 : sample.phases[from];
        return end === undefined || start === undefined ? [] : [end - start];
      }),
    );
    previous = phase;
  }
  return out;
}

/**
 * Which step of moving a workspace a call belongs to. A turn that gives a chat a new sandbox
 * makes these before the sandbox counts as ready; saving a workspace makes the first few.
 */
const PARTS: ReadonlyArray<readonly [string, (call: Call) => boolean]> = [
  ['old sandbox: attach', (call) => call.call === 'SANDBOX resume' || call.call === 'OWN attach'],
  ['old sandbox: pack the workspace and read the archive', (call) => (call.call === 'run' && /du -sk|incorta-export/.test(call.detail)) || (call.call === 'readBinaryFile' && call.detail.includes('incorta-export'))],
  ['object storage: upload', (call) => call.call === 'STORE put'],
  // After a save this is the read-back that checks the stored copy; before a restore it is the download.
  ['object storage: read', (call) => call.call === 'STORE get'],
  ['new sandbox: from the pool or created', (call) => call.call === 'POOL take' || call.call === 'SANDBOX create'],
  ['new sandbox: write the archive and unpack it', (call) => (call.call === 'run' && /incorta-import|-xdev -mindepth 1/.test(call.detail)) || (call.call === 'writeBinaryFile' && call.detail.includes('incorta-import'))],
  ['old sandbox: remove', (call) => call.call === 'destroy' || call.call === 'OWN destroy'],
];

/** Milliseconds per step of moving a workspace, summed over the calls of one operation. */
export function partsOf(calls: Call[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, belongs] of PARTS) {
    const matching = calls.filter(belongs);
    if (matching.length > 0) out[name] = matching.reduce((sum, call) => sum + call.tookMs, 0);
  }
  return out;
}

export function summarizeParts(all: Array<Record<string, number>>): Record<string, Summary | null> {
  const names = [...new Set(all.flatMap((one) => Object.keys(one)))];
  return Object.fromEntries(names.map((name) => [name, summarize(all.flatMap((one) => (one[name] === undefined ? [] : [one[name]])))]));
}

export function report(samples: Sample[]) {
  const asked = samples.flatMap((sample) => (sample.modelRequestMs === undefined ? [] : [sample.modelRequestMs]));
  const answered = samples.flatMap((sample) => (sample.modelRequestMs === undefined ? [] : [sample.firstTextMs - sample.modelRequestMs]));
  const moved = samples.map((sample) => partsOf(sample.calls)).filter((parts) => Object.keys(parts).length > 0);
  return {
    requestToHeadersMs: summarize(samples.map((sample) => sample.headersMs)),
    requestToFirstTextMs: summarize(samples.map((sample) => sample.firstTextMs)),
    requestToEndMs: summarize(samples.map((sample) => sample.totalMs)),
    sandboxReadyMs: summarize(samples.map((sample) => sample.sandboxReadyMs)),
    serverStepsMs: steps(samples),
    // The scripted provider answers at once: what comes before its first request is the product's
    // and the agent's own start, and what comes after is how long an answer takes to reach the browser.
    ...(asked.length === 0 ? {} : { requestToFirstModelRequestMs: summarize(asked), firstModelRequestToFirstTextMs: summarize(answered) }),
    ...(moved.length === 0 ? {} : { workspaceMoveMs: summarizeParts(moved) }),
  };
}

export interface ContainerStats {
  name: string;
  cpuPercent: number;
  memoryMiB: number;
}

export async function dockerStats(names: string[]): Promise<ContainerStats[]> {
  if (names.length === 0) return [];
  const { stdout } = await promisify(execFile)('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}', ...names]);
  return stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [name = '', cpu = '0', memory = '0MiB'] = line.split('|');
      const used = memory.split('/')[0]?.trim() ?? '0MiB';
      const amount = Number.parseFloat(used);
      const memoryMiB = used.endsWith('GiB') ? amount * 1024 : used.endsWith('KiB') ? amount / 1024 : amount;
      return { name, cpuPercent: Number.parseFloat(cpu), memoryMiB: Math.round(memoryMiB * 10) / 10 };
    });
}

/** The two containers of one sandbox: the workload and its egress sidecar. */
export const containersOf = (sandboxId: string): string[] => [`sandbox-${sandboxId}`, `sandbox-egress-${sandboxId}`];

// Named once per benchmark file, so that writing after every scenario keeps to one file.
const RECORD = process.env['BENCH_RECORD'] ?? `benchmark-scripted-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;

/**
 * Writes results to `docs/evidence`, adding to what the record already holds. Each benchmark
 * file writes one new record. A run that is split over several invocations, or that covers
 * several benchmark files, names the record once (`BENCH_RECORD=benchmark-scripted-<name>.json`)
 * and every invocation adds its scenarios to it, so a long run need not be a single process.
 */
export function writeRecord(results: Record<string, unknown>): void {
  if (Object.keys(results).length === 0) return;
  const directory = resolve(import.meta.dirname, '../../../../docs/evidence');
  mkdirSync(directory, { recursive: true });
  if (!/^benchmark-scripted-[\w-]+\.json$/.test(RECORD)) throw new Error('BENCH_RECORD must be a file name of the form benchmark-scripted-<name>.json.');
  const file = resolve(directory, RECORD);
  const earlier = existsSync(file) ? ((JSON.parse(readFileSync(file, 'utf8')) as { results?: Record<string, unknown> }).results ?? {}) : {};
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        kind: 'SCRIPTED PROVIDER - not a measurement of any real model',
        note: 'Real sandboxes, real harness, real agent CLIs. The provider is a local script that answers immediately.',
        recordedAt: new Date().toISOString(),
        samplesPerScenario: SAMPLES,
        poolSize: POOL_SIZE,
        percentiles: 'nearest rank',
        results: { ...earlier, ...results },
      },
      null,
      2,
    )}\n`,
  );
}

async function timed<T>(log: Call[], call: string, detail: string, work: () => Promise<T>): Promise<T> {
  const startMs = performance.now();
  try {
    return await work();
  } finally {
    log.push({ call, detail, startMs, tookMs: performance.now() - startMs });
  }
}

const SESSION_CALLS = [
  'readTextFile', 'readBinaryFile', 'writeFile', 'writeTextFile', 'writeBinaryFile', 'stat', 'listDirectory',
  'run', 'spawn', 'getPortEndpoint', 'addRequestTransformations', 'revokeCredentials', 'destroy',
] as const;

const traced = new WeakSet<OpenSandboxSession>();

/** Notes every call the harness and the product make through a sandbox session. */
export function tracedSession(session: OpenSandboxSession, log: Call[]): OpenSandboxSession {
  // A pooled sandbox passes through two traced hands; its calls are noted once.
  if (traced.has(session)) return session;
  traced.add(session);
  const target = session as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
  for (const name of SESSION_CALLS) {
    const original = target[name];
    if (original === undefined) continue;
    target[name] = (...args: unknown[]) => {
      const first = (args[0] ?? {}) as { command?: string; path?: string; port?: number };
      const detail = String(first.command ?? first.path ?? first.port ?? '').replace(/\s+/g, ' ').slice(0, 110);
      return timed(log, name, detail, () => original(...args));
    };
  }
  return session;
}

/**
 * Notes every sandbox this service creates, reattaches to or removes, and what is done through
 * the sessions it hands out. `who` tells the turn runner's service (SANDBOX) from the
 * application's own (OWN), which the pool and the saving of workspaces use.
 */
export function traceService(service: OpenSandboxService, log: Call[], who: 'SANDBOX' | 'OWN'): OpenSandboxService {
  const create = service.create.bind(service);
  const resume = service.resume.bind(service);
  const attach = service.attach.bind(service);
  const destroy = service.destroy.bind(service);
  service.create = async (...args) => tracedSession(await timed(log, `${who} create`, '', () => create(...args)), log);
  service.resume = async (...args) => tracedSession(await timed(log, `${who} resume`, '', () => resume(...args)), log);
  service.attach = async (id) => tracedSession(await timed(log, `${who} attach`, '', () => attach(id)), log);
  service.destroy = (id) => timed(log, `${who} destroy`, '', () => destroy(id));
  return service;
}

/** When each request reached the scripted provider, on this process's monotonic clock. */
function watchRequests(provider: ScriptedProvider): ProviderRequest[] {
  const arrivals: ProviderRequest[] = [];
  const push = provider.requests.push.bind(provider.requests);
  provider.requests.push = (...requests) => {
    for (const request of requests) {
      let body: { max_tokens?: unknown; max_output_tokens?: unknown; tools?: unknown } = {};
      try {
        body = JSON.parse(request.body) as typeof body;
      } catch {
        // Not a model request.
      }
      const maxTokens = body.max_tokens ?? body.max_output_tokens;
      arrivals.push({
        atMs: performance.now(),
        path: request.path,
        model: request.model,
        messages: request.messages,
        maxTokens: typeof maxTokens === 'number' ? maxTokens : undefined,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
      });
    }
    return push(...requests);
  };
  return arrivals;
}

const SYNTHETIC_KEYS = { ANTHROPIC_API_KEY: `canary-bench-${crypto.randomUUID()}`, OPENAI_API_KEY: `canary-bench-openai-${crypto.randomUUID()}` };

/**
 * The real application with the real harness, every sandbox call noted, for one benchmark file.
 * `start` and `stop` bracket a scenario, because the size of the pool is fixed when the API starts.
 */
export function benchApplication(provider: ScriptedProvider) {
  const arrivals = watchRequests(provider);
  const calls: Call[] = [];
  const chats: Array<{ user: TestUser; id: string }> = [];
  let api: TestApi;

  const start = async (pool: number): Promise<void> => {
    const config = testConfig({ ...SYNTHETIC_KEYS, OPENAI_SPEND_LIMIT_USD: '500', WARM_SANDBOXES: String(pool), MAX_ACTIVE_TURNS: '4' });
    await resetTestData(config);
    // A view of the shared test service, so that tracing it twice never stacks.
    const runner = new HarnessAgentRunner(traceService(Object.create(sandboxes) as OpenSandboxService, calls, 'SANDBOX'), config, STAND_INS, {
      take: async (access) => {
        const session = await timed(calls, 'POOL take', '', () => api.app.get(SandboxPool).take(access));
        return session === undefined ? undefined : tracedSession(session, calls);
      },
    });
    api = await startApi(config, runner, 0, STAND_INS);
    // Saving a workspace goes through the application's own sandbox service and object store.
    traceService(api.app.get(OpenSandboxService), calls, 'OWN');
    const store = api.app.get(SnapshotStore);
    const put = store.put.bind(store);
    const get = store.get.bind(store);
    store.put = (key, body) => timed(calls, 'STORE put', '', () => put(key, body));
    store.get = (key) => timed(calls, 'STORE get', '', () => get(key));
  };

  const deleteChats = async (): Promise<void> => {
    for (const { user, id } of chats.splice(0)) await user.request('DELETE', `/chats/${id}`);
  };

  const stop = async (): Promise<void> => {
    await deleteChats();
    await api.app.get(SandboxPool).drain();
    await api.close();
  };

  const waiting = async (): Promise<string[]> =>
    (await api.database.query<{ id: string }>('select sandbox_id as id from warm_sandboxes')).rows.map((row) => row.id);
  const filled = (): Promise<void> => until(async () => (await waiting()).length === POOL_SIZE, 300_000);

  const newChat = async (agent: Agent): Promise<{ user: TestUser; id: string }> => {
    const user = await TestUser.signIn(api.url);
    const { id } = await user.createChat(agent.agentId, agent.modelId);
    chats.push({ user, id });
    return { user, id };
  };

  const sandboxOf = async (chatId: string): Promise<string> => {
    const id = (await api.database.query<{ id: string | null }>('select sandbox_id as id from chats where id = $1', [chatId])).rows[0]?.id;
    if (id === undefined || id === null) throw new Error('The chat has no sandbox.');
    return id;
  };

  /** Runs a command in the chat's sandbox, outside any turn. */
  const inSandbox = async (chatId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(await sandboxOf(chatId));
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };

  /**
   * One turn, timed from the client side and from the server's own record of it. `alone: false`
   * is for turns that run side by side, where calls and provider requests cannot be told apart.
   */
  const turn = async (user: TestUser, chatId: string, options: { text?: string; alone?: boolean; expected?: string } = {}): Promise<Sample> => {
    const alone = options.alone ?? true;
    if (alone) calls.length = 0;
    const before = arrivals.length;
    const sent = performance.now();
    const response = await user.send(chatId, options.text ?? 'Say hello.');
    const headersMs = performance.now() - sent;
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    let firstTextAt: number | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (firstTextAt === undefined && text.includes('"type":"text-delta"')) firstTextAt = performance.now();
    }
    const totalMs = performance.now() - sent;
    expect(text).toContain(options.expected ?? REPLY.split(' ')[0]);
    const row = (
      await api.database.query<{ phase_ms: Record<string, number>; sandbox_ready_ms: number; sandbox_pooled: boolean | null; sandbox_created: boolean }>(
        'select phase_ms, sandbox_ready_ms, sandbox_pooled, sandbox_created from turns where chat_id = $1 order by started_at desc limit 1',
        [chatId],
      )
    ).rows[0];
    if (row === undefined || firstTextAt === undefined) throw new Error('The turn left no record or produced no text.');
    const firstText = firstTextAt;
    const requests = arrivals.slice(before).map((arrival) => ({ ...arrival, atMs: Math.round(arrival.atMs - sent) }));
    const asked = requests.find((request) => /\/(messages|responses)$/.test(request.path) && request.atMs <= firstText - sent);
    return {
      headersMs: Math.round(headersMs),
      firstTextMs: Math.round(firstTextAt - sent),
      totalMs: Math.round(totalMs),
      ...(alone && asked !== undefined ? { modelRequestMs: asked.atMs, providerRequests: requests } : {}),
      phases: row.phase_ms,
      sandboxReadyMs: row.sandbox_ready_ms,
      pooled: row.sandbox_pooled,
      created: row.sandbox_created,
      // Relative to the moment the turn's request was sent, like everything else in a sample.
      calls: alone ? calls.map((call) => ({ ...call, startMs: call.startMs - sent })) : [],
    };
  };

  return {
    /** The running application. Only valid between `start` and `stop`. */
    get api(): TestApi {
      return api;
    },
    calls,
    start,
    stop,
    deleteChats,
    waiting,
    filled,
    newChat,
    sandboxOf,
    inSandbox,
    turn,
  };
}
