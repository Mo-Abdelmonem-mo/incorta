-- Sandboxes created ahead of time and not yet given to a chat. A row is removed in the same
-- statement that hands the sandbox out, so one sandbox can go to one chat only, and it never
-- comes back: a sandbox that has belonged to a chat is not in this table again.
create table warm_sandboxes (
  sandbox_id text primary key,
  -- The network destination the sandbox was created for; its egress rules are fixed at creation.
  pool_key text not null check (char_length(pool_key) between 1 and 300),
  created_at timestamptz not null default now()
);
create index warm_sandboxes_key_idx on warm_sandboxes (pool_key, created_at);

-- Whether a turn's new sandbox came from that pool, and how far into the turn each step of
-- starting the agent was reached (milliseconds; names only, no content).
alter table turns add column sandbox_pooled boolean;
alter table turns add column phase_ms jsonb;
