import { describe, expect, it, vi } from 'vitest';
import { PROVIDERS, resolveSelection } from '../agents/catalog.js';
import { AppModule } from '../app.module.js';
import type { AppConfig } from '../config/app-config.js';
import type { OpenSandboxService } from '../sandbox/opensandbox.service.js';
import type { AgentTurnRequest } from './agent-runner.js';
import { HarnessAgentRunner } from './harness-agent-runner.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations, resolveDestination } from './provider-destination.js';

const SYNTHETIC = 'canary-unit-test-key';
const REAL_LOOKING = 'sk-ant-api03-not-a-real-key';
const standIn = (origins: Record<string, unknown>): ProviderDestinations =>
  ({ mode: 'stand-in', origins });

describe('where provider traffic goes', () => {
  it('sends a live turn to the catalog host over HTTPS, and only there', () => {
    expect(resolveDestination({ mode: 'live' }, PROVIDERS.anthropic, REAL_LOOKING)).toEqual({
      standIn: undefined,
      credentialPolicy: { host: 'api.anthropic.com', methods: ['POST'], paths: ['/v1/messages'], header: 'x-api-key', scheme: 'https' },
    });
    expect(resolveDestination({ mode: 'live' }, PROVIDERS.openai, 'sk-proj-not-a-real-key').credentialPolicy).toMatchObject({
      host: 'api.openai.com',
      scheme: 'https',
    });
  });

  it('sends a test turn to its stand-in, with the stand-in as the only credential destination', () => {
    const local = standIn({ anthropic: 'http://host.docker.internal', openai: 'https://host.docker.internal' });
    expect(resolveDestination(local, PROVIDERS.anthropic, SYNTHETIC)).toMatchObject({
      standIn: 'http://host.docker.internal',
      credentialPolicy: { host: 'host.docker.internal', scheme: 'http', paths: ['/v1/messages'] },
    });
    expect(resolveDestination(local, PROVIDERS.openai, SYNTHETIC).credentialPolicy.scheme).toBe('https');
  });

  it('refuses when no destination is configured, whatever was passed in its place', () => {
    for (const missing of [undefined, null, {}, { anthropic: { origin: 'http://host.docker.internal' } }, { mode: 'test' }]) {
      expect(() => resolveDestination(missing as never, PROVIDERS.anthropic, SYNTHETIC)).toThrow('no destination is configured');
    }
  });

  it('refuses a stand-in that is missing for the provider, malformed, or a provider address', () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{}, 'no stand-in is configured for anthropic'],
      [{ openai: 'http://host.docker.internal' }, 'no stand-in is configured for anthropic'],
      [{ anthropic: { origin: 'http://host.docker.internal' } }, 'no stand-in is configured for anthropic'],
      [{ anthropic: '' }, 'is not an address'],
      [{ anthropic: 'host.docker.internal' }, 'is not an address'],
      [{ anthropic: 'ftp://host.docker.internal' }, 'must be a plain http or https origin'],
      [{ anthropic: 'http://host.docker.internal/v1' }, 'must be a plain http or https origin'],
      [{ anthropic: 'http://user:pass@host.docker.internal' }, 'must be a plain http or https origin'],
      [{ anthropic: 'https://api.anthropic.com' }, 'cannot be a provider address'],
      [{ anthropic: 'http://console.anthropic.com' }, 'cannot be a provider address'],
      [{ anthropic: 'https://api.openai.com' }, 'cannot be a provider address'],
      [{ anthropic: 'http://api.anthropic.com.' }, 'cannot be a provider address'],
      [{ anthropic: 'http://API.OpenAI.com.:8080' }, 'plain http or https origin'],
    ];
    for (const [origins, reason] of refused) {
      expect(() => resolveDestination(standIn(origins), PROVIDERS.anthropic, SYNTHETIC)).toThrow(reason);
    }
  });

  it('never pairs a synthetic credential with a provider, or a real one with a stand-in', () => {
    expect(() => resolveDestination({ mode: 'live' }, PROVIDERS.anthropic, SYNTHETIC)).toThrow('never sent to a provider');
    expect(() =>
      resolveDestination(standIn({ anthropic: 'http://host.docker.internal' }), PROVIDERS.anthropic, REAL_LOOKING),
    ).toThrow('only a synthetic test credential');
  });

  it('is `live` in the application module, with nothing optional about it', () => {
    const providers = Reflect.getMetadata('providers', AppModule) as Array<{ provide?: unknown; useValue?: unknown }>;
    expect(providers.filter((provider) => provider.provide === PROVIDER_DESTINATIONS)).toEqual([
      { provide: PROVIDER_DESTINATIONS, useValue: { mode: 'live' } },
    ]);
  });
});

describe('the agent runner with a wrong destination', () => {
  const selection = resolveSelection('claude-code', 'claude-haiku-5-5');
  if (selection === undefined) throw new Error('The catalog no longer has the model this test uses.');
  const request = { selection, apiKey: SYNTHETIC, abortSignal: new AbortController().signal } as AgentTurnRequest;
  const config = { sandbox: { packageRegistry: undefined } } as AppConfig;

  // The incident this guards against: a runner built without its stand-ins quietly went live.
  it('creates no sandbox and makes no request when the destination is missing or wrong', async () => {
    const sandboxes = { create: vi.fn(), resume: vi.fn() };
    const wrong: unknown[] = [undefined, {}, { anthropic: { origin: 'http://host.docker.internal' } }, { mode: 'live' }, standIn({})];
    for (const destinations of wrong) {
      const runner = new HarnessAgentRunner(sandboxes as unknown as OpenSandboxService, config, destinations as ProviderDestinations, { take: () => Promise.resolve(undefined) });
      await expect(runner.run(request)).rejects.toThrow('Provider destination refused');
    }
    expect(sandboxes.create).not.toHaveBeenCalled();
    expect(sandboxes.resume).not.toHaveBeenCalled();
  });
});
