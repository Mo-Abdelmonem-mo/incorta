import { describe, expect, it } from 'vitest';
import { toCredentialVaultRequest } from './credential-vault-mapping.js';

const allowedHosts = new Set(['api.anthropic.com']);

describe('toCredentialVaultRequest', () => {
  it('maps a header transformation to a path-scoped HTTPS binding', () => {
    const request = toCredentialVaultRequest({
      transformations: [
        {
          match: {
            host: 'api.anthropic.com',
            path: { startsWith: '/v1/' },
            headers: [{ key: { exact: 'x-api-key' }, value: { exact: 'placeholder' } }],
          },
          transform: { headers: { 'x-api-key': 'real-value' } },
        },
      ],
      allowedHosts,
      scheme: 'https',
    });

    expect(request.bindings).toHaveLength(1);
    const [binding] = request.bindings;
    expect(binding?.match).toEqual({
      schemes: ['https'],
      hosts: ['api.anthropic.com'],
      paths: ['/v1', '/v1/*'],
    });
    expect(request.credentials).toEqual([{ name: `${binding?.name}-0`, source: { value: 'real-value' } }]);
    expect(binding?.auth).toEqual({
      type: 'customHeaders',
      headers: [{ name: 'x-api-key', credential: `${binding?.name}-0` }],
    });
  });

  it('gives the same rule the same name so a repeat replaces it', () => {
    const build = (value: string) =>
      toCredentialVaultRequest({
        transformations: [{ match: { host: 'api.anthropic.com' }, transform: { headers: { authorization: value } } }],
        allowedHosts,
        scheme: 'https',
      }).bindings[0]?.name;
    expect(build('first')).toBe(build('second'));
  });

  it.each([
    ['a host outside the allowlist', { host: 'evil.example' }, /not an allowed destination/],
    ['a regular-expression path', { host: 'api.anthropic.com', path: { regex: '.*' } }, /regular-expression/],
    ['a query-string condition', { host: 'api.anthropic.com', queryString: [{ key: { exact: 'k' } }] }, /query-string/],
  ])('refuses %s instead of widening the rule', (_label, match, message) => {
    expect(() =>
      toCredentialVaultRequest({
        transformations: [{ match, transform: { headers: { 'x-api-key': 'real-value' } } }],
        allowedHosts,
        scheme: 'https',
      }),
    ).toThrow(message);
  });
});
