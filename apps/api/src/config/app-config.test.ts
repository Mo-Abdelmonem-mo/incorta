import { describe, expect, it } from 'vitest';
import { loadAppConfig } from './app-config.js';

const complete = { POSTGRES_PASSWORD: 'p@ss/word', REDIS_PASSWORD: 'r', OPENSANDBOX_API_KEY: 'k' };

describe('loadAppConfig', () => {
  it('applies defaults and percent-encodes passwords in connection URLs', () => {
    const config = loadAppConfig(complete);
    expect(config.apiPort).toBe(3001);
    expect(config.databaseUrl).toBe('postgresql://incorta:p%40ss%2Fword@127.0.0.1:55432/incorta');
    expect(config.openSandbox.domain).toBe('127.0.0.1:8090');
    expect(config.sandbox.image).toBe('incorta-sandbox:local');
  });

  it('treats a provider without a key as unconfigured and allows no spending by default', () => {
    const config = loadAppConfig({ ...complete, ANTHROPIC_API_KEY: '  ', OPENAI_API_KEY: ' key ' });
    expect(config.providers.anthropic).toEqual({ apiKey: undefined, spendLimitMicroUsd: 0 });
    expect(config.providers.openai).toEqual({ apiKey: 'key', spendLimitMicroUsd: 0 });
    const limited = loadAppConfig({ ...complete, ANTHROPIC_SPEND_LIMIT_USD: '3', TURN_RESERVATION_USD: '0.25' });
    expect(limited.providers.anthropic.spendLimitMicroUsd).toBe(3_000_000);
    expect(limited.turns).toEqual({ reservationMicroUsd: 250_000, maxSeconds: 600, maxActive: 2, questionWaitSeconds: 900 });
    expect(() => loadAppConfig({ ...complete, OPENAI_SPEND_LIMIT_USD: '-1' })).toThrow(/OPENAI_SPEND_LIMIT_USD/);
  });

  it('names the missing settings without echoing any value', () => {
    const attempt = () => loadAppConfig({ POSTGRES_PASSWORD: 'super-secret-value' });
    expect(attempt).toThrow(/REDIS_PASSWORD, OPENSANDBOX_API_KEY/);
    expect(attempt).not.toThrow(/super-secret-value/);
  });
});
