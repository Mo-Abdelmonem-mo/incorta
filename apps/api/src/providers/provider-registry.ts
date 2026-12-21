import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { MODELS, type ProviderId, PROVIDERS } from '../agents/catalog.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { openCredential } from './credential-cipher.js';
import type { ProbeResult } from './provider-probe.js';

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export type CredentialSource = 'stored' | 'environment' | 'none';
/** Why a stored credential is not in use although a row exists. A name only, never a detail. */
export type CredentialProblem = 'undecryptable' | 'master_key_missing';

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  state: 'enabled' | 'disabled' | 'removed';
  credential: {
    /** Where the key turns would use comes from right now. `none` while disabled or removed. */
    source: CredentialSource;
    /** Whether the host environment holds a key for this provider. */
    environmentPresent: boolean;
    /** The stored credential: when it was set, by whom, and a fingerprint. Never the value. */
    stored: { fingerprint: string; setAt: string; setBy: string | null } | null;
    problem: CredentialProblem | null;
  };
  lastTest: { result: ProbeResult; at: string } | null;
  /** Informational: what the key could see when discovery last ran. It changes nothing in the catalog. */
  discovery: { at: string; visible: string[]; unknown: string[]; truncated: boolean } | null;
  /** The catalog's models for this provider. Only these can be used, whatever a key can see. */
  models: Array<{ id: string; label: string }>;
  /** The only requests a turn's credential is attached to. Fixed in code. */
  destination: { host: string; methods: ReadonlyArray<string>; paths: ReadonlyArray<string> };
}

export interface ProvidersView {
  providers: ProviderStatus[];
  /** False when the host has no master key: credentials cannot be stored, environment keys still work. */
  storageAvailable: boolean;
}

interface Loaded {
  enabled: boolean;
  removed: boolean;
  storedKey: string | undefined;
  stored: { fingerprint: string; setAt: string; setBy: string | null } | undefined;
  problem: CredentialProblem | undefined;
}

interface ConfigRow {
  providerId: string;
  enabled: boolean;
  removed: boolean;
  lastTestResult: ProbeResult | null;
  lastTestAt: Date | null;
  discovery: { visible?: unknown; unknown?: unknown; truncated?: unknown } | null;
  discoveredAt: Date | null;
}

interface CredentialRow {
  providerId: string;
  keyVersion: number;
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
  fingerprint: string;
  createdAt: Date;
  createdBy: string | null;
}

const CONFIG_COLUMNS = `provider_id as "providerId", enabled, removed, last_test_result as "lastTestResult",
  last_test_at as "lastTestAt", discovery, discovered_at as "discoveredAt"`;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

/**
 * Which providers are in use and which key each one runs with.
 *
 * The key in effect is the credential an administrator stored, if there is one that decrypts,
 * and otherwise the key from the host environment, which stays the way a deployment is first
 * given a key. A disabled or removed provider has no key at all.
 *
 * Reads are synchronous, from a copy held in memory: it is decrypted once when the application
 * starts and again after every change. That is correct because the product runs a single API
 * process; with more than one, a change made through another process would not be seen here.
 * Until the first load has finished nothing is enabled and no key is handed out.
 */
@Injectable()
export class ProviderRegistry implements OnModuleInit {
  private readonly logger = new Logger(ProviderRegistry.name);
  private loaded: ReadonlyMap<ProviderId, Loaded> = new Map();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Awaited before any `onApplicationBootstrap`, so start-up recovery and the warm pool see the real state. */
  async onModuleInit(): Promise<void> {
    await this.reload();
  }

  /** Reads the stored state again. Called at start-up and after every change to it. */
  async reload(): Promise<void> {
    const [configs, credentials] = await Promise.all([
      this.database.query<Pick<ConfigRow, 'providerId' | 'enabled' | 'removed'>>('select provider_id as "providerId", enabled, removed from provider_configs'),
      this.database.query<CredentialRow>(
        `select provider_id as "providerId", key_version as "keyVersion", ciphertext, nonce, auth_tag as "authTag",
                fingerprint, created_at as "createdAt", created_by as "createdBy"
         from provider_credentials where revoked_at is null`,
      ),
    ]);
    const next = new Map<ProviderId, Loaded>();
    for (const id of PROVIDER_IDS) {
      // No row: in use and enabled, as before anything could be configured here.
      const config = configs.rows.find((row) => row.providerId === id);
      const entry: Loaded = { enabled: config?.enabled ?? true, removed: config?.removed ?? false, storedKey: undefined, stored: undefined, problem: undefined };
      const row = credentials.rows.find((candidate) => candidate.providerId === id);
      if (row !== undefined) {
        const masterKey = this.config.credentialMasterKey;
        if (masterKey === undefined) entry.problem = 'master_key_missing';
        else {
          try {
            entry.storedKey = openCredential(masterKey, id, row);
            entry.stored = { fingerprint: row.fingerprint, setAt: row.createdAt.toISOString(), setBy: row.createdBy };
          } catch {
            // Wrong key, an altered row or a row moved from another provider: it counts as not stored.
            entry.problem = 'undecryptable';
          }
        }
        if (entry.problem !== undefined) this.logger.warn(`The stored credential for ${id} is not in use: ${entry.problem}.`);
      }
      next.set(id, entry);
    }
    this.loaded = next;
  }

  /** Whether turns may use this provider. False for a disabled, removed or unknown one. */
  enabled(providerId: ProviderId): boolean {
    const entry = this.loaded.get(providerId);
    return entry !== undefined && entry.enabled && !entry.removed;
  }

  /** The key turns run with, or undefined when the provider is disabled, removed or has no credential. */
  apiKey(providerId: ProviderId): string | undefined {
    return this.enabled(providerId) ? this.credential(providerId)?.apiKey : undefined;
  }

  /**
   * The credential a provider would run with, whether or not it is enabled, so that a key can
   * be tested before the provider is switched on. Undefined for a removed provider.
   */
  credential(providerId: ProviderId): { apiKey: string; source: Exclude<CredentialSource, 'none'> } | undefined {
    const entry = this.loaded.get(providerId);
    if (entry === undefined || entry.removed) return undefined;
    if (entry.storedKey !== undefined) return { apiKey: entry.storedKey, source: 'stored' };
    const fromEnvironment = this.config.providers[providerId].apiKey;
    return fromEnvironment === undefined ? undefined : { apiKey: fromEnvironment, source: 'environment' };
  }

  /** Everything the control center shows about the providers. Carries no credential value. */
  async status(): Promise<ProvidersView> {
    const { rows } = await this.database.query<ConfigRow>(`select ${CONFIG_COLUMNS} from provider_configs`);
    const providers = PROVIDER_IDS.map((id): ProviderStatus => {
      const { label, broker } = PROVIDERS[id];
      const entry = this.loaded.get(id);
      const row = rows.find((candidate) => candidate.providerId === id);
      const state = entry === undefined || entry.removed ? 'removed' : entry.enabled ? 'enabled' : 'disabled';
      return {
        id,
        label,
        state,
        credential: {
          source: state === 'enabled' ? (this.credential(id)?.source ?? 'none') : 'none',
          environmentPresent: this.config.providers[id].apiKey !== undefined,
          stored: entry?.stored ?? null,
          problem: entry?.problem ?? null,
        },
        lastTest: row?.lastTestResult == null || row.lastTestAt === null ? null : { result: row.lastTestResult, at: row.lastTestAt.toISOString() },
        discovery:
          row?.discovery == null || row.discoveredAt === null
            ? null
            : {
                at: row.discoveredAt.toISOString(),
                visible: strings(row.discovery.visible),
                unknown: strings(row.discovery.unknown),
                truncated: row.discovery.truncated === true,
              },
        models: MODELS.filter((model) => model.provider === id).map((model) => ({ id: model.id, label: model.label })),
        destination: { host: broker.host, methods: broker.methods, paths: broker.paths },
      };
    });
    return { providers, storageAvailable: this.config.credentialMasterKey !== undefined };
  }
}
