import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { APP_CONFIG, type AppConfig } from '../src/config/app-config.js';
import { SandboxLifecycle } from '../src/sandbox/sandbox-lifecycle.js';
import { SnapshotStore } from '../src/sandbox/snapshot-store.js';
import { inspectArchive } from '../src/sandbox/workspace-archive.js';
import { type Agent, AGENTS, benchApplication, partsOf, POOL_SIZE, report, type Sample, SAMPLES, summarize, summarizeParts, writeRecord } from './support/bench.js';
import { ScriptedProvider } from './support/scripted-provider.js';

/**
 * What it costs a chat to change sandbox: on a change of agent or model, and when it goes on
 * after its idle sandbox was saved and removed. Real sandboxes, real agent CLIs, the real object
 * store. THE MODEL PROVIDER IS A LOCAL SCRIPT that answers at once: nothing here is a
 * measurement of a model.
 */
const [CLAUDE_CODE, OPENCODE, CODEX] = AGENTS;
const HAIKU: Agent = { name: 'Claude Code on another model', agentId: 'claude-code', modelId: 'claude-haiku-5-5' };

/**
 * The two workspaces every scenario is measured with. The large one is real package source (the
 * image's own copy of npm: about 12 MB of text in 2,400 files, which compresses well) and 8 MiB
 * of random bytes (which do not compress at all), so its archive is neither the best nor the worst case.
 */
const WORKSPACES = [
  {
    name: 'small workspace',
    fill: `cd /workspace && mkdir -p src && printf '<!doctype html><title>Bench</title>\\n' > index.html && head -c 6000 /dev/urandom | base64 > src/app.js && printf '{"name":"bench"}\\n' > package.json`,
  },
  {
    name: 'workspace of about 20 MB',
    fill: 'cd /workspace && cp -r /usr/local/lib/node_modules/npm vendor && head -c 8388608 /dev/urandom > assets.bin',
  },
] as const;
type Workspace = (typeof WORKSPACES)[number];

describe('changing sandbox with a scripted provider', () => {
  const provider = new ScriptedProvider();
  const results: Record<string, unknown> = {};
  const bench = benchApplication(provider);

  /** A chat that has had one turn on `agent` and then had the workspace written into its sandbox. */
  const chatWith = async (agent: Agent, workspace: Workspace, pooled: boolean) => {
    if (pooled) await bench.filled();
    const chat = await bench.newChat(agent);
    await bench.turn(chat.user, chat.id);
    await bench.inSandbox(chat.id, workspace.fill);
    const [bytes = 0, entries = 0] = (await bench.inSandbox(chat.id, 'du -sb /workspace | cut -f1; find /workspace -mindepth 1 | wc -l')).split('\n').map(Number);
    results[`workspaces: the ${workspace.name}`] = { contentBytes: bytes, entries };
    // The measured turn must find the pool as full as a waiting chat would.
    if (pooled) await bench.filled();
    return chat;
  };

  /** The first message after the chat was moved to another agent or model: timed, and then the chat is removed. */
  const switched = async (from: Agent, to: Agent, workspace: Workspace, pooled: boolean): Promise<Sample> => {
    const { user, id } = await chatWith(from, workspace, pooled);
    expect((await user.request('PATCH', `/chats/${id}`, { agentId: to.agentId, modelId: to.modelId })).status).toBe(200);
    const sample = await bench.turn(user, id, { text: 'Say hello again.' });
    expect(sample).toMatchObject({ created: true, pooled });
    await user.request('DELETE', `/chats/${id}`);
    return sample;
  };

  const many = async (one: () => Promise<Sample>): Promise<Sample[]> => {
    const samples: Sample[] = [];
    for (let index = 0; index < SAMPLES; index += 1) samples.push(await one());
    return samples;
  };

  /** What Docker holds for a sandbox outside its image: the writable layers of the workload and of its sidecar. */
  const layers = async (sandboxId: string): Promise<string[]> => {
    const { stdout } = await promisify(execFile)('docker', ['ps', '-s', '--filter', `name=${sandboxId}`, '--format', '{{.Names}}: {{.Size}}']);
    return stdout.trim().split('\n').map((line) => line.replace(sandboxId, '<id>'));
  };

  /**
   * An idle stop and the message after it. The stop packs the workspace in the sandbox, stores
   * the archive, reads it back to check it and removes the sandbox; the next message downloads
   * it into a new sandbox.
   */
  const savedAndRestored = async (workspace: Workspace, pooled: boolean) => {
    const lifecycle = bench.api.app.get(SandboxLifecycle);
    const save: number[] = [];
    const saveParts: Array<Record<string, number>> = [];
    const check: number[] = [];
    const restore: Sample[] = [];
    let stored: unknown;
    for (let index = 0; index < SAMPLES; index += 1) {
      const { user, id } = await chatWith(CLAUDE_CODE, workspace, pooled);
      const onDisk = index === 0 ? await layers(await bench.sandboxOf(id)) : undefined;
      bench.calls.length = 0;
      const began = performance.now();
      const saved = await lifecycle.stop(id, 'idle');
      save.push(performance.now() - began);
      saveParts.push(partsOf([...bench.calls]));
      if (onDisk !== undefined) stored = { archiveBytes: saved.bytes, archiveEntries: saved.entries, writableLayersBeforeTheStop: onDisk };

      // The check of an archive runs in the API process and holds its event loop while it runs.
      const key = (await bench.api.database.query<{ key: string }>('select object_key as key from workspace_snapshots where chat_id = $1', [id])).rows[0]?.key ?? '';
      const archive = await bench.api.app.get(SnapshotStore).get(key);
      if (archive === undefined) throw new Error('The saved workspace is not in the object store.');
      const checking = performance.now();
      inspectArchive(archive, bench.api.app.get<AppConfig>(APP_CONFIG).sandbox.archive);
      check.push(performance.now() - checking);

      if (pooled) await bench.filled();
      const sample = await bench.turn(user, id, { text: 'Say hello again.' });
      expect(sample).toMatchObject({ created: true, pooled });
      restore.push(sample);
      await user.request('DELETE', `/chats/${id}`);
    }
    return { save, saveParts, check, restore, stored };
  };

  /** Stored copies of deleted chats are removed by the sweep; the next reset of the test data would only forget them. */
  const finish = async (): Promise<void> => {
    await bench.deleteChats();
    await bench.api.app.get(SandboxLifecycle).sweep();
    await bench.stop();
  };

  beforeAll(async () => {
    await provider.start();
  });

  // After each scenario, so that a run cut short keeps what it had measured.
  afterEach(() => {
    writeRecord(results);
  });

  afterAll(async () => {
    await provider.stop();
  });

  it('switch to another agent, without the pool', async () => {
    await bench.start(0);
    try {
      for (const workspace of WORKSPACES) {
        results[`switch OpenCode -> Claude Code, ${workspace.name}: first message, sandbox created during the turn`] = report(
          await many(() => switched(OPENCODE, CLAUDE_CODE, workspace, false)),
        );
      }
    } finally {
      await finish();
    }
  });

  it('switch to another agent, with the pool', async () => {
    await bench.start(POOL_SIZE);
    try {
      for (const workspace of WORKSPACES) {
        results[`switch OpenCode -> Claude Code, ${workspace.name}: first message, sandbox from the pool`] = report(
          await many(() => switched(OPENCODE, CLAUDE_CODE, workspace, true)),
        );
      }
    } finally {
      await finish();
    }
  });

  it('switch between other pairs, with the pool and the small workspace', async () => {
    await bench.start(POOL_SIZE);
    try {
      const [small] = WORKSPACES;
      for (const [from, to, what] of [
        [CLAUDE_CODE, OPENCODE, 'switch Claude Code -> OpenCode'],
        [CLAUDE_CODE, CODEX, 'switch Claude Code -> Codex (another provider)'],
        [CLAUDE_CODE, HAIKU, 'switch of the model only, Claude Code'],
      ] as const) {
        results[`${what}, ${small.name}: first message, sandbox from the pool`] = report(await many(() => switched(from, to, small, true)));
      }
    } finally {
      await finish();
    }
  });

  it.each([
    ['with the pool', true],
    ['without the pool', false],
  ] as const)('idle stop and the message after it, %s', async (_, pooled) => {
    await bench.start(pooled ? POOL_SIZE : 0);
    try {
      for (const workspace of WORKSPACES) {
        const { save, saveParts, check, restore, stored } = await savedAndRestored(workspace, pooled);
        const how = pooled ? 'sandbox from the pool' : 'sandbox created during the turn';
        results[`restore, ${workspace.name}: first message after an idle stop, ${how}`] = report(restore);
        // Saving does not depend on the pool, so it is recorded once.
        if (!pooled) continue;
        results[`snapshot, ${workspace.name}: idle stop (pack, upload, read back, remove the sandbox)`] = { totalMs: summarize(save), stepsMs: summarizeParts(saveParts) };
        results[`snapshot, ${workspace.name}: what is stored`] = stored;
        results[`snapshot, ${workspace.name}: checking the archive in the API process (synchronous)`] = summarize(check);
      }
    } finally {
      await finish();
    }
  });
});
