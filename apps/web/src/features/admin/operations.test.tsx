import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AdminSandbox, RoutingView, SeriesPoint } from '@/api/admin';
import type { TurnRuntime } from '@/api/types';
import { formatCount } from '@/lib/format';
import { bucketLabel, chartLayout, chartMax, chartSummary, latestMeasured, MiniChart } from './charts';
import { modelHealth } from './HealthPanel';
import { actionBlocked, blockedNote, confirmation, formatBytes, sandboxStatusText, shortId, turnsText, workText } from './SandboxesPanel';
import { runSettings, sandboxOrigin } from './OverviewScreen';
import { pageRangeText } from './UsageByChat';

const CHAT = '3f2a9c1e-0000-4000-8000-000000000001';

const sandbox = (over: Partial<AdminSandbox> = {}): AdminSandbox => ({
  kind: 'chat',
  sandboxId: 'sbx-1',
  chatId: CHAT,
  ownerId: 'u1',
  ownerEmail: 'nora@example.test',
  providerId: 'anthropic',
  agentId: 'claude-code',
  modelId: 'claude-sonnet-5-5',
  turns: 3,
  usageCostMicroUsd: 41_000,
  lifecycle: 'running',
  runtimeState: 'Running',
  createdAt: '2026-12-21T09:00:00.000Z',
  lastUsedAt: '2026-12-21T09:30:00.000Z',
  expiresAt: '2026-12-21T10:30:00.000Z',
  activeTurnId: null,
  limits: { cpu: '1', memory: '2Gi' },
  usage: { cpuPercent: 12.5, memoryUsedMiB: 300, memoryTotalMiB: 2048 },
  snapshot: null,
  error: null,
  ...over,
});

describe('starting conditions of a playground run', () => {
  const runtime: TurnRuntime = {
    operation: 'playground',
    profileId: null,
    effort: null,
    maxOutputTokens: null,
    providerRetries: null,
    timeoutSeconds: 900,
    promptVersion: null,
    skills: [],
    skillsOutcome: 'none',
    skillsRejected: [],
    attempts: [],
  };

  it('tells a new, a pooled and a reused sandbox apart', () => {
    expect(sandboxOrigin({ sandboxCreated: true, sandboxPooled: false })).toBe('New sandbox');
    expect(sandboxOrigin({ sandboxCreated: true, sandboxPooled: true })).toBe('From the warm pool');
    expect(sandboxOrigin({ sandboxCreated: false, sandboxPooled: null })).toBe('Reused sandbox');
    expect(sandboxOrigin({ sandboxCreated: null, sandboxPooled: null })).toBe('No sandbox');
  });

  it('names the settings the turn recorded, and says so when it recorded none', () => {
    expect(runSettings({ runtime })).toBe('default effort');
    expect(
      runSettings({
        runtime: { ...runtime, profileId: 'fast', effort: 'low', maxOutputTokens: 2048, skills: [{ name: 'tables', version: 2, contentHash: 'h', reason: 'always' }] },
      }),
    ).toBe('Fast profile, low effort, at most 2,048 tokens out, skills: tables v2');
    expect(runSettings({ runtime: null })).toBe('Settings not recorded');
  });
});

describe('sandboxes in the control center', () => {
  it('names a chat by the start of its id, never by a title', () => {
    expect(shortId(CHAT)).toBe('3f2a9c1e');
    expect(shortId(null)).toBe('\u2014');
  });

  it('says which agent and model work in a sandbox, and how many turns its cost covers', () => {
    const catalog = { agents: [{ id: 'claude-code', label: 'Claude Code' }], models: [] };
    expect(workText(sandbox(), catalog)).toBe('Claude Code \u00b7 claude-sonnet-5-5');
    expect(workText(sandbox({ agentId: null, modelId: null }), catalog)).toBe('\u2014');
    expect([turnsText(0), turnsText(1), turnsText(1200)]).toEqual(['0 turns', '1 turn', '1,200 turns']);
  });

  it('allows all three actions on an idle sandbox when workspaces can be saved', () => {
    for (const action of ['save', 'stop', 'delete'] as const) expect(actionBlocked(action, sandbox(), true)).toBeNull();
    expect(blockedNote(sandbox(), true)).toBeNull();
  });

  it('blocks every action while a turn runs, and says why', () => {
    const busy = sandbox({ activeTurnId: 't1' });
    for (const action of ['save', 'stop', 'delete'] as const) expect(actionBlocked(action, busy, true)).toBe('A turn is running in this chat. Stop the turn first.');
    expect(blockedNote(busy, true)).toBe('A turn is running in this chat. Stop the turn first.');
  });

  it('blocks saving and stopping, but not deleting, when no object storage is configured', () => {
    expect(actionBlocked('save', sandbox(), false)).toMatch(/No object storage is configured/);
    expect(actionBlocked('stop', sandbox(), false)).toMatch(/No object storage is configured/);
    expect(actionBlocked('delete', sandbox(), false)).toBeNull();
    expect(blockedNote(sandbox(), false)).toMatch(/No object storage is configured/);
  });

  it('offers nothing for a warm-pool sandbox, a stopped chat or a workspace being saved', () => {
    const warm = sandbox({ kind: 'warm', chatId: null, ownerEmail: null, lifecycle: 'warm' });
    const stopped = sandbox({ sandboxId: null, lifecycle: 'stopped', runtimeState: null });
    const saving = sandbox({ lifecycle: 'saving' });
    for (const action of ['save', 'stop', 'delete'] as const) {
      expect(actionBlocked(action, warm, true)).toBe('A warm-pool sandbox belongs to no chat.');
      expect(actionBlocked(action, stopped, true)).toBe('This chat has no sandbox, only a saved workspace.');
      expect(actionBlocked(action, saving, true)).toBe('Its workspace is being saved.');
    }
    // A warm-pool row has no menu, so it needs no reason under one.
    expect(blockedNote(warm, true)).toBeNull();
  });

  it('says the state in words, and what the sandbox server reports when that differs', () => {
    expect(sandboxStatusText(sandbox())).toBe('Running');
    expect(sandboxStatusText(sandbox({ runtimeState: 'Paused' }))).toBe('Running (server: Paused)');
    expect(sandboxStatusText(sandbox({ runtimeState: null }))).toBe('Running (the sandbox server does not report it)');
    expect(sandboxStatusText(sandbox({ sandboxId: null, lifecycle: 'stopped', runtimeState: null }))).toBe('Stopped, workspace saved');
    expect(sandboxStatusText(sandbox({ kind: 'warm', lifecycle: 'warm' }))).toBe('Warm pool, not in use');
  });

  it('says before stopping that running processes are lost and the files are saved first', () => {
    const asked = confirmation('stop', sandbox());
    expect(asked.title).toBe('Stop the sandbox of chat 3f2a9c1e of nora@example.test?');
    expect(asked.text).toContain('Its files are saved first');
    expect(asked.text).toContain('Everything running in it is lost');
    expect(asked.confirm).toBe('Save and stop');
  });

  it('says before deleting that unsaved files are lost: all of them, or those changed since the last save', () => {
    const never = confirmation('delete', sandbox());
    expect(never.title).toBe('Delete the sandbox of chat 3f2a9c1e of nora@example.test without saving?');
    expect(never.text).toContain('Everything running in it is lost');
    expect(never.text).toContain('all of its files are lost');
    expect(never.text).toContain('The conversation itself is kept.');

    const saved = confirmation('delete', sandbox({ snapshot: { version: 2, bytes: 10, entries: 1, createdAt: '2026-12-21T09:40:00.000Z', reason: 'admin' } }));
    expect(saved.text).toContain('Files changed since the workspace was saved on');
    expect(saved.text).toContain('that saved copy is kept');
    expect(saved.text).not.toContain('all of its files are lost');
  });

  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('usage by chat', () => {
  it('says which chats a page shows', () => {
    expect(pageRangeText({ total: 57, offset: 0, shown: 20 })).toBe('1 to 20 of 57');
    expect(pageRangeText({ total: 57, offset: 40, shown: 17 })).toBe('41 to 57 of 57');
    expect(pageRangeText({ total: 0, offset: 0, shown: 0 })).toBe('None');
    expect(pageRangeText({ total: 3, offset: 20, shown: 0 })).toBe('None on this page, of 3');
  });
});

describe('charts', () => {
  const points = [
    { label: '19 Dec', value: 2 },
    { label: '20 Dec', value: 8 },
    { label: '21 Dec', value: 0 },
    { label: '22 Dec', value: null },
  ];

  it('describes a chart in words: the highest point, the latest, and how many there are', () => {
    expect(chartSummary('Turns started per day', points, formatCount)).toBe('Turns started per day: 4 points. Highest 8 at 20 Dec. Latest 0 at 21 Dec.');
    expect(chartSummary('Median time to first output per day', [{ label: 'a', value: null }], formatCount)).toBe('Median time to first output per day: nothing was measured.');
  });

  it('scales marks to the highest value, keeps a mark for zero and leaves a gap where nothing was measured', () => {
    expect(chartMax(points)).toBe(8);
    const layout = chartLayout(points);
    expect(layout).toHaveLength(4);
    expect(layout[3]).toBeNull();
    const [low, high, zero] = layout;
    expect(high?.height).toBeGreaterThan((low?.height ?? 0) * 3);
    expect(zero?.height).toBe(1);
    // Everything stays inside the drawing.
    for (const mark of layout) {
      if (mark === null) continue;
      expect(mark.x).toBeGreaterThanOrEqual(0);
      expect(mark.x + mark.width).toBeLessThanOrEqual(280);
      expect(mark.y).toBeGreaterThanOrEqual(0);
      expect(mark.y + mark.height).toBeLessThanOrEqual(64);
    }
    // All zeros is a flat baseline, not a division by zero.
    expect(chartLayout([{ label: 'a', value: 0 }])[0]?.height).toBe(1);
  });

  it('renders a named picture that stretches to its box, with a readable headline and each value on its mark', () => {
    const html = renderToStaticMarkup(<MiniChart format={formatCount} headline="10" headlineLabel="in the window" kind="bars" points={points} title="Turns started per day" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Turns started per day: 4 points. Highest 8 at 20 Dec. Latest 0 at 21 Dec."');
    expect(html).toContain('viewBox="0 0 280 64"');
    expect(html).toContain('w-full');
    expect(html).not.toMatch(/<svg[^>]* width=/);
    expect(html).toContain('<figcaption');
    expect(html).toContain('<title>20 Dec: 8</title>');
    expect(html.match(/<rect/g)).toHaveLength(3);
    // Nothing moves, so there is no animation to switch off for reduced motion.
    expect(html).not.toMatch(/animate|transition/);
  });

  it('draws a line only through measured points', () => {
    const html = renderToStaticMarkup(<MiniChart format={formatCount} headline="8" headlineLabel="latest" kind="line" points={points} title="Median" />);
    expect(html.match(/<polyline/g)).toHaveLength(1);
    expect(html.match(/<rect/g)).toHaveLength(3);
  });

  it('shortens a day or an hour for the axis', () => {
    expect(bucketLabel('2026-12-21', 'days')).toBe('21 Dec');
    expect(bucketLabel('2026-12-21 14:00', 'hours')).toBe('14:00');
    expect(bucketLabel('odd', 'days')).toBe('odd');
  });

  it('finds the latest measurement, skipping hours without one', () => {
    const point = (firstOutputP50: number | null): SeriesPoint => ({
      bucket: 'b', turns: 0, failed: 0, usageCostMicroUsd: 0, firstOutputP50, firstOutputP95: null, activeP50: null, sandboxNew: 0, sandboxPooled: 0, sandboxReused: 0,
    });
    expect(latestMeasured([point(500), point(900), point(null)], (entry) => entry.firstOutputP50)).toBe(900);
    expect(latestMeasured([point(null)], (entry) => entry.firstOutputP50)).toBeUndefined();
  });
});

describe('model health', () => {
  const routing: Pick<RoutingView, 'pairs' | 'availability'> = {
    pairs: [
      { agentId: 'claude-code', agentLabel: 'Claude Code', modelId: 'claude-sonnet-5-5', modelLabel: 'Claude Sonnet 5.5', providerId: 'anthropic', enabled: true, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'claude-sonnet-5-5', modelLabel: 'Claude Sonnet 5.5', providerId: 'anthropic', enabled: true, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'gpt-5.4-mini', modelLabel: 'GPT-5.4 mini', providerId: 'openai', enabled: false, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'gpt-5.6-sol', modelLabel: 'GPT-5.6 Sol', providerId: 'openai', enabled: true, configured: false },
    ],
    availability: [
      { key: 'anthropic/claude-sonnet-5-5', state: 'closed', failures: 0, retryAt: null },
      { key: 'openai/gpt-5.4-mini', state: 'open', failures: 3, retryAt: null },
      { key: 'openai/gpt-5.6-sol', state: 'closed', failures: 0, retryAt: null },
      { key: 'openai/unlisted', state: 'half_open', failures: 1, retryAt: null },
    ],
  };

  it('states the breaker in words, whether a model is switched off, and when its provider cannot be used at all', () => {
    expect(modelHealth(routing)).toEqual([
      { key: 'anthropic/claude-sonnet-5-5', modelLabel: 'Claude Sonnet 5.5', providerId: 'anthropic', breaker: 'Closed: Available', usable: true, failures: 0, offered: 'Offered with Claude Code and OpenCode' },
      { key: 'openai/gpt-5.4-mini', modelLabel: 'GPT-5.4 mini', providerId: 'openai', breaker: 'Open: Not tried for now', usable: true, failures: 3, offered: 'Switched off' },
      // A closed breaker says nothing when the provider has no credential or is disabled.
      { key: 'openai/gpt-5.6-sol', modelLabel: 'GPT-5.6 Sol', providerId: 'openai', breaker: 'Closed: no outage seen', usable: false, failures: 0, offered: 'Not usable: its provider is disabled or has no credential' },
      { key: 'openai/unlisted', modelLabel: 'unlisted', providerId: 'openai', breaker: 'Half-open: Trying one request', usable: false, failures: 1, offered: 'Not usable: its provider is disabled or has no credential' },
    ]);
  });
});
