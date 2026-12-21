import { type ProviderId, PROVIDERS } from '../agents/catalog.js';
import { type ProviderDestinations, resolveDestination } from '../turns/provider-destination.js';

/**
 * The one request the API process itself makes with a provider credential: listing the models a
 * key can see, for an explicit connection test or model discovery in the control center.
 *
 * Where it goes is fixed here, per provider, and nowhere else: the host is the catalog's broker
 * host over HTTPS (or the stand-in a test names), the path and the header are the provider's
 * documented list-models endpoint. An administrator supplies none of them, so there is nothing
 * to aim at another address. Redirects are refused, not followed, the wait and the answer's size
 * are bounded, and nothing the provider answered is passed on: only one of four codes.
 *
 * Adding a provider takes three things, and this table is checked by the compiler for the first:
 * a catalog entry with its broker policy (`agents/catalog.ts`), which gives it a destination; an
 * entry here if it documents a list-models endpoint; and an agent adapter that can run its
 * models. Until all three exist a provider is not supported and is not listed anywhere.
 */
const LIST_MODELS: Readonly<Record<ProviderId, { path: string; headers: (apiKey: string) => Record<string, string> }>> = {
  // One page of up to 1000; `has_more` says whether the list went on.
  anthropic: { path: '/v1/models?limit=1000', headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }) },
  openai: { path: '/v1/models', headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }) },
};

export type ProbeResult = 'ok' | 'unauthorized' | 'unreachable' | 'unexpected';

export interface ModelListing {
  result: ProbeResult;
  /** Model ids the key can see. Empty unless the result is `ok`. */
  modelIds: string[];
  /** True when the provider had more models than were read, so "not listed" proves nothing. */
  truncated: boolean;
}

/** The credential and the configured destination do not go together (a test value for a provider, or the reverse). Nothing was sent. */
export class DestinationRefusedError extends Error {
  constructor() {
    super('The credential cannot be sent to the configured destination.');
    this.name = 'DestinationRefusedError';
  }
}

const TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_MODEL_IDS = 500;
/** Model ids are text a provider chose. Anything that does not look like an id is dropped, not shown. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const failed = (result: ProbeResult): ModelListing => ({ result, modelIds: [], truncated: false });

/** Reads the body up to the limit. Undefined when it is larger. */
async function readBounded(response: Response): Promise<string | undefined> {
  if (response.body === null) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the stream, so the rest is never downloaded.
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > MAX_RESPONSE_BYTES) return undefined;
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

function readListing(text: string): ModelListing {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failed('unexpected');
  }
  const data: unknown = (parsed as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return failed('unexpected');
  const ids = new Set<string>();
  for (const entry of data as unknown[]) {
    const id: unknown = (entry as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && MODEL_ID.test(id)) ids.add(id);
  }
  const hasMore = (parsed as { has_more?: unknown }).has_more === true;
  return { result: 'ok', modelIds: [...ids].slice(0, MAX_MODEL_IDS), truncated: hasMore || ids.size > MAX_MODEL_IDS };
}

/**
 * Asks the provider which models this key can see. Throws `DestinationRefusedError` before
 * anything is sent when the key and the destination do not go together; every other outcome is
 * a code. No error text and no part of the answer other than model ids leaves this function.
 */
export async function listProviderModels(destinations: ProviderDestinations, providerId: ProviderId, apiKey: string): Promise<ModelListing> {
  const provider = PROVIDERS[providerId];
  let standIn: string | undefined;
  try {
    ({ standIn } = resolveDestination(destinations, provider, apiKey));
  } catch {
    throw new DestinationRefusedError();
  }
  const origin = standIn ?? `https://${provider.broker.host}`;
  const { path, headers } = LIST_MODELS[providerId];
  const url = new URL(path, origin);
  // The address is built from constants; this only guards the constants against a future mistake.
  if (url.origin !== origin || (standIn === undefined && url.protocol !== 'https:')) throw new DestinationRefusedError();

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers(apiKey) },
      // A redirect could carry the request, and with it the credential, to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      return failed('unauthorized');
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return failed('unexpected');
    }
    const text = await readBounded(response);
    return text === undefined ? failed('unexpected') : readListing(text);
  } catch {
    // Refused connection, failed name lookup, TLS failure, redirect or time-out. Which one is not reported.
    return failed('unreachable');
  }
}
