import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../src/agents/catalog.js';
import { SYNTHETIC_KEY_PREFIX } from '../src/turns/provider-destination.js';
import { TEST_API_KEY, testConfig } from './support/backend.js';
import { PROVIDER_KEY_VARIABLES } from './support/env.js';
import { sandboxes, TEST_DESTINATION } from './support/sandbox.js';

/** The rules that keep automated tests away from real providers. None of this starts a sandbox. */
describe('test isolation from real providers', () => {
  it('holds no provider credential from the environment, only synthetic ones', () => {
    for (const name of PROVIDER_KEY_VARIABLES) expect(process.env[name]).toBeUndefined();
    const { providers } = testConfig();
    expect(providers.anthropic.apiKey).toBe(TEST_API_KEY);
    expect(TEST_API_KEY.startsWith(SYNTHETIC_KEY_PREFIX)).toBe(true);
    expect(providers.openai.apiKey).toBeUndefined();
  });

  it('refuses to open a test sandbox towards a provider or any other outside host', async () => {
    const policy = { ...PROVIDERS.anthropic.broker, scheme: 'https' as const };
    const refused = [
      { allowedHosts: [PROVIDERS.anthropic.broker.host] },
      { allowedHosts: [PROVIDERS.openai.broker.host] },
      { allowedHosts: [TEST_DESTINATION, 'example.com'] },
      { allowedHosts: [TEST_DESTINATION], credentialPolicy: policy },
    ];
    for (const access of refused) {
      await expect(sandboxes.create(access)).rejects.toThrow('A test sandbox may only reach');
      await expect(sandboxes.resume('00000000-0000-4000-8000-000000000000', access)).rejects.toThrow('A test sandbox may only reach');
    }
  });
});
