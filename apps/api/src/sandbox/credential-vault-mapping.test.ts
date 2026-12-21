import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import { describe, expect, it } from 'vitest';
import { type CredentialPolicy, LEASE_NAME, toCredentialVaultRequest, VAULT_ENTRY } from './credential-vault-mapping.js';

const PLACEHOLDER = `aisdkhc_${'a'.repeat(43)}`;

const anthropic: CredentialPolicy = {
  host: 'api.anthropic.com',
  methods: ['POST'],
  paths: ['/v1/messages'],
  header: 'x-api-key',
  scheme: 'https',
};
const openai: CredentialPolicy = {
  host: 'api.openai.com',
  methods: ['POST'],
  paths: ['/v1/responses'],
  header: 'authorization',
  scheme: 'https',
};

/** The shape both harness adapters produce, as captured from the pinned packages. */
function rule(
  host: string,
  header: string,
  sandboxValue: string,
  realValue: string,
  extra: Partial<HarnessV1RequestTransformation['match']> = {},
): HarnessV1RequestTransformation {
  return {
    match: { host, headers: [{ key: { exact: header }, value: { exact: sandboxValue } }], ...extra },
    transform: { headers: { [header]: realValue } },
  };
}

describe('toCredentialVaultRequest', () => {
  it('maps the Anthropic rule to a substitution limited to the policy destination, method and path', () => {
    const request = toCredentialVaultRequest([rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'real-key')], anthropic, 600);
    expect(request).toEqual({
      credentials: [{ name: VAULT_ENTRY, source: { value: 'real-key' } }],
      bindings: [
        {
          name: expect.stringMatching(/^provider-[0-9a-f]{16}-600s$/) as string,
          match: { schemes: ['https'], hosts: ['api.anthropic.com'], methods: ['POST'], paths: ['/v1/messages'] },
          auth: {
            type: 'passthrough',
            substitutions: [{ credential: VAULT_ENTRY, placeholder: PLACEHOLDER, in: ['header'] }],
          },
        },
      ],
    });
  });

  it('gives every stored credential its own lease name with its lifetime, and refuses one without a lifetime', () => {
    const rules = [rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'real-key')];
    const names = [1, 2].map(() => toCredentialVaultRequest(rules, anthropic, 330).bindings[0]?.name ?? '');
    expect(names[0]).not.toBe(names[1]);
    expect(names.map((name) => LEASE_NAME.exec(name)?.[1])).toEqual(['330', '330']);
    for (const lifetime of [0, -1, 1.5, Number.NaN, 86_401]) {
      expect(() => toCredentialVaultRequest(rules, anthropic, lifetime)).toThrow(/needs a lifetime/);
    }
  });

  it('extracts the bare secret from a Bearer header and ignores the path the harness suggests', () => {
    const request = toCredentialVaultRequest(
      [rule('api.openai.com', 'Authorization', `Bearer ${PLACEHOLDER}`, 'Bearer real-key', { path: { startsWith: '/v1' } })],
      openai,
      600,
    );
    expect(request.credentials).toEqual([{ name: VAULT_ENTRY, source: { value: 'real-key' } }]);
    expect(request.bindings[0]?.match.paths).toEqual(['/v1/responses']);
    expect(request.bindings[0]?.match.methods).toEqual(['POST']);
  });

  it.each([
    ['no policy', [rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'k')], undefined, /no credential policy/],
    ['another host', [rule('attacker.example', 'x-api-key', PLACEHOLDER, 'k')], anthropic, /not the provider destination/],
    ['another provider', [rule('api.openai.com', 'authorization', `Bearer ${PLACEHOLDER}`, 'Bearer k')], anthropic, /not the provider destination/],
    ['another header', [rule('api.anthropic.com', 'cookie', PLACEHOLDER, 'k')], anthropic, /only the x-api-key header/],
    ['no rule', [], anthropic, /exactly one rule/],
    [
      'two rules',
      [rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'k'), rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'k')],
      anthropic,
      /exactly one rule/,
    ],
    ['a value that is not a placeholder', [rule('api.anthropic.com', 'x-api-key', 'anything', 'k')], anthropic, /not a harness placeholder/],
    ['a mismatched prefix', [rule('api.openai.com', 'authorization', `Bearer ${PLACEHOLDER}`, 'Basic k')], openai, /does not correspond/],
    ['an empty secret', [rule('api.openai.com', 'authorization', `Bearer ${PLACEHOLDER}`, 'Bearer ')], openai, /does not correspond/],
    [
      'a query-string match',
      [rule('api.anthropic.com', 'x-api-key', PLACEHOLDER, 'k', { queryString: [{ key: { exact: 'a' }, value: { exact: 'b' } }] })],
      anthropic,
      /query-string/,
    ],
    [
      'a rule without a header match',
      [{ match: { host: 'api.anthropic.com' }, transform: { headers: { 'x-api-key': 'k' } } }],
      anthropic,
      /exactly one credential header/,
    ],
  ] as const)('refuses %s', (_, transformations, policy, message) => {
    expect(() => toCredentialVaultRequest(transformations, policy, 600)).toThrow(message);
  });

  it('never puts the secret in an error message', () => {
    const secret = 'super-secret-value';
    for (const bad of [rule('attacker.example', 'x-api-key', PLACEHOLDER, secret), rule('api.anthropic.com', 'x-api-key', 'nope', secret)]) {
      try {
        toCredentialVaultRequest([bad], anthropic, 600);
        expect.unreachable();
      } catch (error) {
        expect(String(error)).not.toContain(secret);
      }
    }
  });
});
