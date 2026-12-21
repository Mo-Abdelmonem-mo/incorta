import { Inject, Injectable } from '@nestjs/common';
import { type Queryable, recordAudit } from '../admin/audit.js';
import { MODELS, type ProviderId, PROVIDERS } from '../agents/catalog.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations, resolveDestination } from '../turns/provider-destination.js';
import { credentialFingerprint, sealCredential } from './credential-cipher.js';
import { DestinationRefusedError, listProviderModels, type ModelListing } from './provider-probe.js';
import { ProviderRegistry, type ProvidersView } from './provider-registry.js';

/** Connection tests and discoveries one administrator may start per minute: each is a request to a provider. */
const PROBES_PER_MINUTE = 10;
/** Discovered ids that are not in the catalog are shown for information; a long list is cut. */
const MAX_UNKNOWN_IDS = 100;

const removedError = (): ApiError => new ApiError(409, 'provider_removed', 'This provider has been removed. Add it again first.');

/**
 * What an administrator can change about a provider: whether it is in use, and the credential
 * stored for it. The value of a credential enters through `setCredential` and goes nowhere but
 * the cipher: it is not logged, audited, returned or put into an error.
 *
 * Changes run one at a time and each ends by refreshing the registry's in-memory copy, so the
 * next turn sees it. Spending limits, the catalog and where a credential may be sent are not
 * touched by anything here.
 */
@Injectable()
export class ProvidersService {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ProviderRegistry) private readonly registry: ProviderRegistry,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(PROVIDER_DESTINATIONS) private readonly destinations: ProviderDestinations,
  ) {}

  view(): Promise<ProvidersView> {
    return this.registry.status();
  }

  /** Brings a removed provider back, disabled: it is switched on as a separate, deliberate step. */
  add(actor: Principal, id: ProviderId): Promise<ProvidersView> {
    return this.change(async () => {
      if (!(await this.isRemoved(id))) throw new ApiError(409, 'provider_already_added', 'This provider is already added.');
      await this.database.transaction(async (client) => {
        await this.saveState(client, actor, id, { enabled: false, removed: false });
        await recordAudit(client, { actorId: actor.userId, action: 'provider_added', target: id });
      });
    });
  }

  setEnabled(actor: Principal, id: ProviderId, enabled: boolean): Promise<ProvidersView> {
    return this.change(async () => {
      if (await this.isRemoved(id)) throw removedError();
      await this.database.transaction(async (client) => {
        await this.saveState(client, actor, id, { enabled, removed: false });
        await recordAudit(client, { actorId: actor.userId, action: enabled ? 'provider_enabled' : 'provider_disabled', target: id });
      });
    });
  }

  /** Takes a provider out of use and destroys its stored credential. The environment key is not used either until it is added again. */
  remove(actor: Principal, id: ProviderId): Promise<ProvidersView> {
    return this.change(async () => {
      if (await this.isRemoved(id)) throw removedError();
      await this.database.transaction(async (client) => {
        await this.saveState(client, actor, id, { enabled: false, removed: true });
        const revoked = await this.revokeCurrent(client, actor, id);
        await this.forgetProbes(client, id);
        await recordAudit(client, {
          actorId: actor.userId,
          action: 'provider_removed',
          target: id,
          detail: { storedCredentialRevoked: revoked !== undefined },
        });
      });
    });
  }

  /** Stores a credential, replacing the one in use if there is one. The replaced value is destroyed, not kept. */
  setCredential(actor: Principal, id: ProviderId, value: string): Promise<ProvidersView> {
    return this.change(async () => {
      const masterKey = this.config.credentialMasterKey;
      if (masterKey === undefined) {
        throw new ApiError(
          503,
          'credential_storage_unavailable',
          'This server has no key for encrypting stored credentials, so nothing was stored. Set CREDENTIAL_MASTER_KEY on the host (`pnpm setup:env`) and restart the API.',
        );
      }
      if (await this.isRemoved(id)) throw removedError();
      try {
        // The same rule as for a key from the environment: a test value never goes to a provider, a real one never to a stand-in.
        resolveDestination(this.destinations, PROVIDERS[id], value);
      } catch {
        throw new ApiError(422, 'credential_not_accepted', 'This value cannot be used as a credential for this provider here. Nothing was stored.');
      }
      const sealed = sealCredential(masterKey, id, value);
      const fingerprint = credentialFingerprint(masterKey, id, value);
      await this.database.transaction(async (client) => {
        const previous = await this.revokeCurrent(client, actor, id);
        await client.query(
          `insert into provider_credentials (provider_id, key_version, ciphertext, nonce, auth_tag, fingerprint, created_by)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [id, sealed.keyVersion, sealed.ciphertext, sealed.nonce, sealed.authTag, fingerprint, actor.userId],
        );
        // What was tested or discovered was about another key.
        await this.forgetProbes(client, id);
        await recordAudit(client, {
          actorId: actor.userId,
          action: previous === undefined ? 'provider_credential_stored' : 'provider_credential_replaced',
          target: id,
          detail: { fingerprint, ...(previous === undefined ? {} : { previousFingerprint: previous }) },
        });
      });
    });
  }

  /** Destroys the stored credential. The provider then runs on the environment key, if the host has one. */
  revokeCredential(actor: Principal, id: ProviderId): Promise<ProvidersView> {
    return this.change(async () => {
      await this.database.transaction(async (client) => {
        const fingerprint = await this.revokeCurrent(client, actor, id);
        if (fingerprint === undefined) throw new ApiError(404, 'no_stored_credential', 'No credential is stored for this provider.');
        await this.forgetProbes(client, id);
        await recordAudit(client, { actorId: actor.userId, action: 'provider_credential_revoked', target: id, detail: { fingerprint } });
      });
    });
  }

  /** Asks the provider whether the credential in effect is accepted. Records the outcome as a code. */
  test(actor: Principal, id: ProviderId): Promise<ProvidersView> {
    return this.change(async () => {
      const { listing, source } = await this.probe(actor, id);
      await this.database.transaction(async (client) => {
        await this.saveTest(client, id, listing);
        await recordAudit(client, { actorId: actor.userId, action: 'provider_connection_tested', target: id, detail: { result: listing.result, source } });
      });
    });
  }

  /**
   * Asks the provider which models the credential can see, and records which catalog models are
   * among them. It never adds a model: a price and an adapter that runs it are not known for
   * anything outside the catalog.
   */
  discover(actor: Principal, id: ProviderId): Promise<ProvidersView> {
    return this.change(async () => {
      const { listing, source } = await this.probe(actor, id);
      const catalog = MODELS.filter((model) => model.provider === id).map((model) => model.id);
      const visible = catalog.filter((modelId) => listing.modelIds.includes(modelId));
      const unknown = listing.modelIds.filter((modelId) => !catalog.includes(modelId));
      await this.database.transaction(async (client) => {
        await this.saveTest(client, id, listing);
        if (listing.result === 'ok') {
          await client.query('update provider_configs set discovery = $2, discovered_at = now() where provider_id = $1', [
            id,
            JSON.stringify({ visible, unknown: unknown.slice(0, MAX_UNKNOWN_IDS), truncated: listing.truncated || unknown.length > MAX_UNKNOWN_IDS }),
          ]);
        }
        await recordAudit(client, {
          actorId: actor.userId,
          action: 'provider_models_discovered',
          target: id,
          detail: { result: listing.result, source, catalogModelsVisible: visible.length, otherModels: unknown.length },
        });
      });
    });
  }

  private async probe(actor: Principal, id: ProviderId): Promise<{ listing: ModelListing; source: string }> {
    const credential = this.registry.credential(id);
    if (credential === undefined) throw new ApiError(409, 'provider_has_no_credential', 'This provider has no credential to test.');
    this.limiter.take(`provider-probe:${actor.userId}`, PROBES_PER_MINUTE, 60);
    try {
      return { listing: await listProviderModels(this.destinations, id, credential.apiKey), source: credential.source };
    } catch (error) {
      if (error instanceof DestinationRefusedError) {
        throw new ApiError(409, 'destination_refused', 'This credential may not be sent to the configured destination. Nothing was sent.');
      }
      throw error;
    }
  }

  /** Runs one change at a time, then refreshes the copy turns read from, whether or not the change went through. */
  private change(work: () => Promise<void>): Promise<ProvidersView> {
    const run = this.queue.then(async () => {
      try {
        await work();
      } finally {
        await this.registry.reload();
      }
      return this.registry.status();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async isRemoved(id: ProviderId): Promise<boolean> {
    const { rows } = await this.database.query<{ removed: boolean }>('select removed from provider_configs where provider_id = $1', [id]);
    return rows[0]?.removed === true;
  }

  private async saveState(queryable: Queryable, actor: Principal, id: ProviderId, state: { enabled: boolean; removed: boolean }): Promise<void> {
    await queryable.query(
      `insert into provider_configs (provider_id, enabled, removed, updated_by) values ($1, $2, $3, $4)
       on conflict (provider_id) do update set enabled = excluded.enabled, removed = excluded.removed, updated_at = now(), updated_by = excluded.updated_by`,
      [id, state.enabled, state.removed, actor.userId],
    );
  }

  /** Destroys the ciphertext of the credential in use and keeps the record of it. Returns its fingerprint, if there was one. */
  private async revokeCurrent(queryable: Queryable, actor: Principal, id: ProviderId): Promise<string | undefined> {
    const { rows } = await queryable.query<{ fingerprint: string }>(
      `update provider_credentials set revoked_at = now(), revoked_by = $2, ciphertext = null, nonce = null, auth_tag = null
       where provider_id = $1 and revoked_at is null returning fingerprint`,
      [id, actor.userId],
    );
    return rows[0]?.fingerprint;
  }

  private async forgetProbes(queryable: Queryable, id: ProviderId): Promise<void> {
    await queryable.query(
      'update provider_configs set last_test_result = null, last_test_at = null, discovery = null, discovered_at = null where provider_id = $1',
      [id],
    );
  }

  /** A provider without a row is in use and enabled, so a first test writes a row that says exactly that. */
  private async saveTest(queryable: Queryable, id: ProviderId, listing: ModelListing): Promise<void> {
    await queryable.query(
      `insert into provider_configs (provider_id, last_test_result, last_test_at) values ($1, $2, now())
       on conflict (provider_id) do update set last_test_result = excluded.last_test_result, last_test_at = excluded.last_test_at`,
      [id, listing.result],
    );
  }
}
