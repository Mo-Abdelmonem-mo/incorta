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

  it('names the missing settings without echoing any value', () => {
    const attempt = () => loadAppConfig({ POSTGRES_PASSWORD: 'super-secret-value' });
    expect(attempt).toThrow(/REDIS_PASSWORD, OPENSANDBOX_API_KEY/);
    expect(attempt).not.toThrow(/super-secret-value/);
  });
});
