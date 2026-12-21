-- A chat's agent and model can now be changed, and a turn can fall back to another agent or
-- provider. A sandbox reaches one provider, fixed when it is created, and an agent's session
-- belongs to the agent and model that made it, so the chat remembers what its sandbox and its
-- session were made for:
--   sandbox_provider_id  the provider the chat's sandbox can reach
--   session_agent_id     the agent and model whose session `agent_session` is
--   sandbox_state        none: no sandbox and nothing saved; running: it has a sandbox;
--                        saving: its workspace is being saved, so no turn may start;
--                        stopped: no sandbox, and a saved workspace to restore
--   sandbox_used_at      when the sandbox was last used by a turn, the file panel or the preview
--   sandbox_error        why the last save, stop or restore failed: a name, never a message
alter table chats add column sandbox_provider_id text;
alter table chats add column session_agent_id text;
alter table chats add column session_model_id text;
alter table chats add column sandbox_state text not null default 'none'
  check (sandbox_state in ('none', 'running', 'saving', 'stopped'));
alter table chats add column sandbox_used_at timestamptz;
alter table chats add column sandbox_error text check (char_length(sandbox_error) <= 60);

-- Chats that already have a sandbox: it was created for the chat's provider, and its session is
-- the chat's agent's.
update chats set sandbox_state = 'running', sandbox_provider_id = provider_id, sandbox_used_at = updated_at
  where sandbox_id is not null;
update chats set session_agent_id = agent_id, session_model_id = model_id where agent_session is not null;

-- Saved workspaces. A row is written only after the stored object was read back and matched its
-- hash, so every row names an archive that could be restored when it was written.
--   object_key   where the archive is in object storage; made from ids, never from user input
--   sha256       of the archive as stored; checked again before it is unpacked
--   format       how the archive was made, so a later version can tell whether it can read it
--   image        the sandbox image the workspace was saved from
create table workspace_snapshots (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references chats (id) on delete cascade,
  owner_id uuid references users (id) on delete set null,
  version integer not null check (version > 0),
  object_key text not null unique check (char_length(object_key) between 1 and 300),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  entries integer not null check (entries >= 0),
  format text not null,
  image text not null,
  -- How it came to be: an idle stop, an administrator, or a move between sandboxes.
  reason text not null check (reason in ('idle', 'admin', 'manual')),
  created_at timestamptz not null default now(),
  unique (chat_id, version)
);
create index workspace_snapshots_chat_idx on workspace_snapshots (chat_id, version desc);

-- Objects whose chat was deleted, or that a newer snapshot replaced, until the store confirms
-- they are gone. Deleting a chat must not depend on object storage answering.
create table snapshot_removals (
  object_key text primary key,
  created_at timestamptz not null default now()
);
create function queue_snapshot_removal() returns trigger language plpgsql as $$
begin
  insert into snapshot_removals (object_key) values (old.object_key) on conflict do nothing;
  return old;
end $$;
create trigger workspace_snapshots_removed after delete on workspace_snapshots
  for each row execute function queue_snapshot_removal();

-- The agent a chat asked for when another one answered; null when they are the same.
alter table turns add column requested_agent_id text;
