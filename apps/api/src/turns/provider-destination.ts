import { type ProviderDefinition, type ProviderId, PROVIDERS } from '../agents/catalog.js';
import type { CredentialPolicy } from '../sandbox/credential-vault-mapping.js';

/**
 * Where provider traffic goes. There is no default: the application module says `live`, a test
 * names its local stand-ins, and anything else stops the turn before a sandbox exists.
 */
export type ProviderDestinations =
  | { mode: 'live' }
  | { mode: 'stand-in'; origins: Partial<Record<ProviderId, string>> };

export const PROVIDER_DESTINATIONS = Symbol('PROVIDER_DESTINATIONS');

/**
 * Every credential used by a test starts with this. A credential that does is never sent to a
 * provider, and one that does not is never sent to a stand-in, so the two kinds of
 * configuration cannot be combined by mistake in either direction.
 */
export const SYNTHETIC_KEY_PREFIX = 'canary-';

export interface ProviderDestination {
  /** Origin of the local stand-in. Undefined when the destination is the provider itself. */
  standIn: string | undefined;
  credentialPolicy: CredentialPolicy;
}

function refuse(reason: string): never {
  throw new Error(`Provider destination refused: ${reason}.`);
}

/** True for a provider's own host and for anything under the same registrable domain. */
function belongsToAProvider(hostname: string): boolean {
  return Object.values(PROVIDERS).some(({ broker }) => {
    const domain = broker.host.split('.').slice(-2).join('.');
    // "api.openai.com." names the same host as "api.openai.com".
    const name = hostname.replace(/\.+$/, '');
    return name === domain || name.endsWith(`.${domain}`);
  });
}

/**
 * Decides where one turn's model requests go and which requests may carry the credential.
 * Throws instead of guessing: a turn whose destination is unclear must not reach the network.
 */
export function resolveDestination(
  destinations: ProviderDestinations,
  provider: ProviderDefinition,
  apiKey: string,
): ProviderDestination {
  // Checked at run time as well as by the compiler: tests run without a type check.
  const mode: unknown = (destinations as { mode?: unknown } | undefined)?.mode;
  const synthetic = apiKey.startsWith(SYNTHETIC_KEY_PREFIX);

  if (mode === 'live') {
    if (synthetic) refuse('a synthetic test credential is never sent to a provider');
    return { standIn: undefined, credentialPolicy: { ...provider.broker, scheme: 'https' } };
  }
  if (mode !== 'stand-in') refuse('no destination is configured');

  if (!synthetic) refuse('only a synthetic test credential may be sent to a stand-in');
  const origin = (destinations as { origins?: Partial<Record<ProviderId, unknown>> }).origins?.[provider.id];
  if (typeof origin !== 'string') refuse(`no stand-in is configured for ${provider.id}`);
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    refuse(`the stand-in for ${provider.id} is not an address`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== origin) {
    refuse(`the stand-in for ${provider.id} must be a plain http or https origin`);
  }
  if (belongsToAProvider(url.hostname)) refuse('a stand-in cannot be a provider address');
  return {
    standIn: origin,
    credentialPolicy: { ...provider.broker, host: url.hostname, scheme: url.protocol === 'https:' ? 'https' : 'http' },
  };
}
