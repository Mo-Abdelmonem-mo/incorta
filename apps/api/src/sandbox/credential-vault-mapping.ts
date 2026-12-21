import { randomBytes } from 'node:crypto';
import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import type { CredentialVaultCreateRequest } from '@alibaba-group/opensandbox';

export type BrokeredScheme = 'https' | 'http';

/** Where, and only where, a provider credential may be attached to a sandbox request. */
export interface CredentialPolicy {
  host: string;
  methods: ReadonlyArray<string>;
  /** Exact request paths. */
  paths: ReadonlyArray<string>;
  /** Lower-case name of the header that carries the credential. */
  header: string;
  /** Plain HTTP exists only so tests can use a local fixture as the destination. */
  scheme: BrokeredScheme;
}

/** Name of the single credential and the single binding a sandbox vault may hold. */
export const VAULT_ENTRY = 'provider';

const PLACEHOLDER = /aisdkhc_[A-Za-z0-9_-]{43}/;

/**
 * The binding's name carries how long it may be used: "provider-<random>-<seconds>s". The
 * vault itself has no expiry, so the sidecar addon (`egress/incorta_guard.py`) reads this name,
 * notes when it first injects under it, and refuses once the time is up. That holds without
 * the API: a rule left behind by an API that died stops working on its own. The random part
 * makes every stored credential a new lease.
 */
export const LEASE_NAME = /^provider-[0-9a-f]{16}-([1-9]\d{0,5})s$/;
const leaseName = (lifetimeSeconds: number): string => `${VAULT_ENTRY}-${randomBytes(8).toString('hex')}-${String(lifetimeSeconds)}s`;

function refuse(reason: string): never {
  throw new Error(`Credential brokering refused: ${reason}.`);
}

/**
 * Translates the one request transformation a harness adapter asks for into an
 * OpenSandbox Credential Vault entry.
 *
 * The adapter gives the sandbox a random placeholder and asks the sandbox provider to swap
 * it for the real value after the request has left the workload. The harness says which
 * header; the destination, methods and paths come from our own policy and never from the
 * harness. The swap is a substitution of that exact placeholder, so a request that does not
 * carry this session's placeholder leaves unchanged. Anything else is refused, not widened.
 */
export function toCredentialVaultRequest(
  transformations: ReadonlyArray<HarnessV1RequestTransformation>,
  policy: CredentialPolicy | undefined,
  lifetimeSeconds: number,
): CredentialVaultCreateRequest {
  if (policy === undefined) refuse('this sandbox has no credential policy');
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > 86_400) refuse('the credential needs a lifetime between a second and a day');
  const [rule, ...others] = transformations;
  if (rule === undefined || others.length > 0) refuse('exactly one rule is expected');

  const { match, transform } = rule;
  if (match.host !== policy.host) refuse(`${match.host} is not the provider destination`);
  if (match.queryString !== undefined && match.queryString.length > 0) {
    refuse('query-string matching is not supported');
  }

  const [matcher, ...extraMatchers] = match.headers ?? [];
  const [header, ...extraHeaders] = Object.entries(transform.headers);
  if (matcher === undefined || extraMatchers.length > 0 || header === undefined || extraHeaders.length > 0) {
    refuse('exactly one credential header is expected');
  }
  if (matcher.key === undefined || matcher.value === undefined || !('exact' in matcher.key) || !('exact' in matcher.value)) {
    refuse('the header match must be exact');
  }
  const [headerName, realValue] = header;
  if (matcher.key.exact.toLowerCase() !== policy.header || headerName.toLowerCase() !== policy.header) {
    refuse(`only the ${policy.header} header may carry the credential`);
  }

  // "Bearer <placeholder>" becomes "Bearer <secret>": whatever surrounds the placeholder must
  // be identical on both sides, and what replaces it is the secret.
  const expected = matcher.value.exact;
  const placeholder = PLACEHOLDER.exec(expected)?.[0];
  if (placeholder === undefined) refuse('the sandbox value is not a harness placeholder');
  const [prefix = '', suffix = ''] = expected.split(placeholder);
  const secret = realValue.slice(prefix.length, realValue.length - suffix.length);
  if (!realValue.startsWith(prefix) || !realValue.endsWith(suffix) || secret.length === 0) {
    refuse('the real header does not correspond to the placeholder header');
  }

  return {
    credentials: [{ name: VAULT_ENTRY, source: { value: secret } }],
    bindings: [
      {
        name: leaseName(lifetimeSeconds),
        match: {
          schemes: [policy.scheme],
          hosts: [policy.host],
          methods: [...policy.methods],
          paths: [...policy.paths],
        },
        auth: {
          type: 'passthrough',
          substitutions: [{ credential: VAULT_ENTRY, placeholder, in: ['header'] }],
        },
      },
    ],
  };
}
