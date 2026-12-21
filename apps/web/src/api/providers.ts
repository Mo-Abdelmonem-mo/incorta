import { api } from './client';

/**
 * Providers and their credentials in the control center. The shapes mirror
 * apps/api/src/providers. No response carries a credential: the value travels one way, in the
 * body of `setProviderCredential`, and only a fingerprint of it ever comes back.
 */

export type ProbeResult = 'ok' | 'unauthorized' | 'unreachable' | 'unexpected';
export type CredentialSource = 'stored' | 'environment' | 'none';
export type CredentialProblem = 'undecryptable' | 'master_key_missing';

export interface ProviderStatus {
  id: string;
  label: string;
  state: 'enabled' | 'disabled' | 'removed';
  credential: {
    /** Where the key turns use comes from right now. `none` while disabled or removed. */
    source: CredentialSource;
    environmentPresent: boolean;
    stored: { fingerprint: string; setAt: string; setBy: string | null } | null;
    problem: CredentialProblem | null;
  };
  lastTest: { result: ProbeResult; at: string } | null;
  discovery: { at: string; visible: string[]; unknown: string[]; truncated: boolean } | null;
  models: Array<{ id: string; label: string }>;
  destination: { host: string; methods: string[]; paths: string[] };
}

export interface ProvidersView {
  providers: ProviderStatus[];
  /** False when the host has no key for encrypting stored credentials. */
  storageAvailable: boolean;
}

const path = (id: string, rest = ''): string => `/admin/providers/${encodeURIComponent(id)}${rest}`;

export const getProviders = (signal?: AbortSignal): Promise<ProvidersView> => api('/admin/providers', { signal });

export const setProviderEnabled = (id: string, enabled: boolean): Promise<ProvidersView> => api(path(id), { method: 'PUT', json: { enabled } });

export const removeProvider = (id: string): Promise<ProvidersView> => api(path(id), { method: 'DELETE' });

export const addProvider = (id: string): Promise<ProvidersView> => api(path(id, '/add'), { method: 'POST' });

export const setProviderCredential = (id: string, apiKey: string): Promise<ProvidersView> =>
  api(path(id, '/credential'), { method: 'PUT', json: { apiKey } });

export const revokeProviderCredential = (id: string): Promise<ProvidersView> => api(path(id, '/credential'), { method: 'DELETE' });

export const testProvider = (id: string): Promise<ProvidersView> => api(path(id, '/test'), { method: 'POST' });

export const discoverProviderModels = (id: string): Promise<ProvidersView> => api(path(id, '/discover'), { method: 'POST' });
