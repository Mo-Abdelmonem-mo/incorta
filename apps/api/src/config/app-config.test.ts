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
    expect(limited.turns).toEqual({ reservationMicroUsd: 250_000, maxSeconds: 600, maxActive: 2, maxActivePerUser: 2, questionWaitSeconds: 300 });
    expect(() => loadAppConfig({ ...complete, OPENAI_SPEND_LIMIT_USD: '-1' })).toThrow(/OPENAI_SPEND_LIMIT_USD/);
  });

  it('gives up on an unanswered question before an unused sandbox would be stopped', () => {
    const wait = (values: Record<string, string>): number => loadAppConfig({ ...complete, ...values }).turns.questionWaitSeconds;
    expect(wait({})).toBeLessThan(loadAppConfig(complete).sandbox.idleStopSeconds);
    expect(wait({ IDLE_SANDBOX_SECONDS: '60' })).toBe(60);
    expect(wait({ IDLE_SANDBOX_SECONDS: '0', QUESTION_WAIT_SECONDS: '1200' })).toBe(1200);
  });

  it('marks the session cookie Secure only for an HTTPS origin, and accepts no other outside origin', () => {
    expect(loadAppConfig(complete)).toMatchObject({ webOrigins: ['http://localhost:5173'], secureCookies: false });
    expect(loadAppConfig({ ...complete, WEB_ORIGIN: 'https://workspace.example.com' })).toMatchObject({
      webOrigins: ['https://workspace.example.com'],
      secureCookies: true,
    });
    for (const origin of ['http://workspace.example.com', 'https://workspace.example.com/app', 'workspace.example.com']) {
      expect(() => loadAppConfig({ ...complete, WEB_ORIGIN: origin })).toThrow(/WEB_ORIGIN/);
    }
  });

  it('requires the mirror secret whenever a mirror is configured', () => {
    const mirror = { ...complete, PACKAGE_REGISTRY_URL: 'http://192.168.65.254:4873' };
    expect(() => loadAppConfig(mirror)).toThrow(/PACKAGE_REGISTRY_SECRET/);
    expect(() => loadAppConfig({ ...mirror, PACKAGE_REGISTRY_SECRET: 'short' })).toThrow(/PACKAGE_REGISTRY_SECRET/);
    expect(loadAppConfig({ ...mirror, PACKAGE_REGISTRY_SECRET: 's'.repeat(48) }).sandbox.packageRegistry).toEqual({
      url: 'http://192.168.65.254:4873',
      address: '192.168.65.254',
      port: 4873,
      tokenSecret: 's'.repeat(48),
    });
    expect(loadAppConfig(complete).sandbox.packageRegistry).toBeUndefined();
  });

  it('names the missing settings without echoing any value', () => {
    const attempt = () => loadAppConfig({ POSTGRES_PASSWORD: 'super-secret-value' });
    expect(attempt).toThrow(/REDIS_PASSWORD, OPENSANDBOX_API_KEY/);
    expect(attempt).not.toThrow(/super-secret-value/);
  });
});
