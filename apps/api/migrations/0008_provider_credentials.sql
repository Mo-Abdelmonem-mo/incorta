-- What an administrator set for a provider in the control center. A provider without a row is
-- in use and enabled, as it was before this table existed: the key from the host environment
-- keeps working with nothing stored here. Which providers exist is decided by the catalog in
-- code, never by a row.
create table provider_configs (
  provider_id text primary key check (provider_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(provider_id) <= 40),
  -- Disabled: no turn may use the provider and no key is handed out for it.
  enabled boolean not null default true,
  -- Removed: as disabled, and its stored credential is gone. Adding it again brings it back disabled.
  removed boolean not null default false,
  -- The last explicit connection test: a short code, never anything the provider answered.
  last_test_result text check (last_test_result in ('ok', 'unauthorized', 'unreachable', 'unexpected')),
  last_test_at timestamptz,
  -- The last model discovery: { "visible": [catalog model ids], "unknown": [ids], "truncated": bool }.
  discovery jsonb,
  discovered_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null,
  check (not (removed and enabled))
);

-- Provider keys an administrator stored. The value exists only as AES-256-GCM ciphertext; the
-- key that decrypts it is on the host (CREDENTIAL_MASTER_KEY) and never in this database. The
-- provider id and key version are authenticated with the ciphertext, so a row copied to another
-- provider does not decrypt. A revoked or replaced row keeps who, when and the fingerprint, and
-- loses its ciphertext for good.
create table provider_credentials (
  id bigint generated always as identity primary key,
  provider_id text not null check (provider_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(provider_id) <= 40),
  -- Which master key encrypted it. 1 until a rotation procedure exists.
  key_version integer not null check (key_version > 0),
  ciphertext bytea,
  nonce bytea check (nonce is null or octet_length(nonce) = 12),
  auth_tag bytea check (auth_tag is null or octet_length(auth_tag) = 16),
  -- First 8 hex digits of a keyed hash of the value. Tells two keys apart; reveals nothing of either.
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{8}$'),
  created_at timestamptz not null default now(),
  created_by uuid references users (id) on delete set null,
  revoked_at timestamptz,
  revoked_by uuid references users (id) on delete set null,
  check ((revoked_at is null) = (ciphertext is not null and nonce is not null and auth_tag is not null))
);
-- At most one credential in use per provider.
create unique index provider_credentials_current_idx on provider_credentials (provider_id) where revoked_at is null;
