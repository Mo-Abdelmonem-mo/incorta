import { describe, expect, it } from 'vitest';
import { costMicroUsd, MODELS, PROVIDERS, resolveSelection } from './catalog.js';

describe('agent and model catalog', () => {
  it('resolves only the combinations it lists', () => {
    expect(resolveSelection('claude-code', 'claude-sonnet-5-5')).toMatchObject({
      agent: { id: 'claude-code' },
      provider: { id: 'anthropic', credentialEnv: 'ANTHROPIC_API_KEY' },
    });
    expect(resolveSelection('opencode', 'gpt-5.6-sol')?.provider.id).toBe('openai');
    expect(resolveSelection('opencode', 'claude-haiku-5-5')?.provider.id).toBe('anthropic');
    // Claude Code runs Anthropic models only.
    expect(resolveSelection('claude-code', 'gpt-5.6-sol')).toBeUndefined();
    // Codex runs OpenAI models only.
    expect(resolveSelection('codex', 'gpt-5.6-sol')?.provider.id).toBe('openai');
    expect(resolveSelection('codex', 'claude-haiku-5-5')).toBeUndefined();
    expect(resolveSelection('opencode', 'unknown-model')).toBeUndefined();
    expect(resolveSelection('__proto__', 'claude-sonnet-5-5')).toBeUndefined();
  });

  it('gives every provider one destination, POST only, on a single exact path', () => {
    expect(PROVIDERS.anthropic.broker).toEqual({ host: 'api.anthropic.com', methods: ['POST'], paths: ['/v1/messages'], header: 'x-api-key' });
    expect(PROVIDERS.openai.broker).toEqual({ host: 'api.openai.com', methods: ['POST'], paths: ['/v1/responses'], header: 'authorization' });
    for (const model of MODELS) expect(Object.values(model.pricing).every((price) => price >= 0)).toBe(true);
  });

  it('prices usage per million tokens and rounds up', () => {
    const pricing = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
    expect(costMicroUsd(pricing, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(7000);
    expect(costMicroUsd(pricing, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 5, cacheWriteTokens: 1 })).toBe(3);
    expect(costMicroUsd(pricing, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 0 })).toBe(1);
  });
});
