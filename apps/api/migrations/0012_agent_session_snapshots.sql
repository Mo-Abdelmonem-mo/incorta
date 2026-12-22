-- The agent's own conversation, saved next to the workspace it belongs to. A row is written only
-- after the stored object was read back and matched its hash. It goes when its workspace copy
-- goes, whatever removed that one, and its object is then queued like the workspace's.
--   agent_id, model_id, provider_id   what the session was made with; it is continued by nothing else
--   native_id   the agent's own name for the conversation. The only part of the agent's resume
--               state that is kept: no bridge address, key or environment
create table agent_session_snapshots (
  snapshot_id uuid primary key references workspace_snapshots (id) on delete cascade,
  agent_id text not null,
  model_id text not null,
  provider_id text not null,
  native_id text not null check (char_length(native_id) between 1 and 100),
  object_key text not null unique check (char_length(object_key) between 1 and 300),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  format text not null
);
create trigger agent_session_snapshots_removed after delete on agent_session_snapshots
  for each row execute function queue_snapshot_removal();
