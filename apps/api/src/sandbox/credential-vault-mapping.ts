import { createHash } from 'node:crypto';
import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import type { CredentialVaultCreateRequest } from '@alibaba-group/opensandbox';

export type BrokeredScheme = 'https' | 'http';

/**
 * Translates harness request transformations into OpenSandbox Credential Vault entries.
 *
 * The harness gives the sandbox a placeholder and asks the sandbox provider to swap in
 * the real header value after the request has left the sandbox. The vault does that in
 * the egress sidecar, so the real value never exists inside the workload.
 *
 * Anything the vault cannot express exactly is rejected instead of being widened.
 */
export function toCredentialVaultRequest(options: {
  transformations: ReadonlyArray<HarnessV1RequestTransformation>;
  allowedHosts: ReadonlySet<string>;
  scheme: BrokeredScheme;
}): CredentialVaultCreateRequest {
  const credentials: CredentialVaultCreateRequest['credentials'] = [];
  const bindings: CredentialVaultCreateRequest['bindings'] = [];

  for (const { match, transform } of options.transformations) {
    if (!options.allowedHosts.has(match.host)) {
      throw new Error(`Credential brokering refused: ${match.host} is not an allowed destination.`);
    }
    if (match.queryString !== undefined && match.queryString.length > 0) {
      throw new Error('Credential brokering refused: query-string matching is not supported.');
    }

    // Stable names make a repeated call replace an entry instead of accumulating copies.
    const bindingName = `rt-${createHash('sha256')
      .update(JSON.stringify([match.host, match.path ?? null, match.method ?? null]))
      .digest('hex')
      .slice(0, 16)}`;

    const headers = Object.entries(transform.headers).map(([name, value], index) => {
      const credential = `${bindingName}-${index}`;
      credentials.push({ name: credential, source: { value } });
      return { name, credential };
    });
    if (headers.length === 0) continue;

    bindings.push({
      name: bindingName,
      match: {
        schemes: [options.scheme],
        hosts: [match.host],
        ...(match.path === undefined ? {} : { paths: toVaultPaths(match.path) }),
        ...(match.method === undefined ? {} : { methods: [...match.method] }),
      },
      auth: { type: 'customHeaders', headers },
    });
  }

  return { credentials, bindings };
}

function toVaultPaths(path: NonNullable<HarnessV1RequestTransformation['match']['path']>): string[] {
  if ('exact' in path) return [path.exact];
  if ('startsWith' in path) {
    const prefix = path.startsWith.replace(/\/+$/, '');
    return [prefix, `${prefix}/*`];
  }
  throw new Error('Credential brokering refused: regular-expression path matching is not supported.');
}
