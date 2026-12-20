-- People who use the workspace. Roles are assigned out of band; nothing a user sends can set one.
create table users (
  id uuid primary key default gen_random_uuid(),
  role text not null default 'user' check (role in ('user', 'admin')),
  created_at timestamptz not null default now()
);

-- Browser sessions. Only a hash of the cookie value is stored.
create table auth_sessions (
  token_hash bytea primary key,
  user_id uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table chats (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  -- The selection is fixed when the chat is created and validated against the catalog.
  agent_id text not null,
  provider_id text not null,
  model_id text not null,
  -- The chat's one sandbox, and the harness state needed to continue its agent session.
  -- Both stay on the server.
  sandbox_id text,
  agent_session jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index chats_owner_idx on chats (owner_id, updated_at desc);

-- Messages in the AI SDK UI message shape. Ids come from clients, so they are unique per chat only.
create table messages (
  chat_id uuid not null references chats (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 100),
  position bigint generated always as identity,
  role text not null check (role in ('user', 'assistant')),
  parts jsonb not null,
  metadata jsonb,
  created_at timestamptz not null default now(),
  primary key (chat_id, id)
);
create index messages_order_idx on messages (chat_id, position);

-- One row per agent turn. It is the single record of a turn's lifecycle and of what it cost,
-- so it outlives its chat: deleting a chat must not erase spending.
create table turns (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid references chats (id) on delete set null,
  owner_id uuid not null references users (id) on delete cascade,
  client_request_id text not null,
  status text not null check (
    status in ('running', 'awaiting_answer', 'completed', 'cancelled', 'failed', 'interrupted')
  ),
  assistant_message_id text not null,
  pending_question jsonb,
  error_code text,
  agent_id text not null,
  provider_id text not null,
  model_id text not null,
  input_tokens bigint,
  output_tokens bigint,
  cache_read_tokens bigint,
  cache_write_tokens bigint,
  -- What the agent reported, kept for comparison. It comes from inside the sandbox.
  reported_cost_microusd bigint,
  -- Held against the provider budget while the turn runs.
  reserved_microusd bigint not null check (reserved_microusd >= 0),
  -- What the turn is finally charged. Null while it is running.
  cost_microusd bigint,
  pricing_version text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  -- Sending the same request twice must not run, or bill, twice.
  unique (chat_id, client_request_id)
);
-- A chat runs one turn at a time.
create unique index turns_one_active_per_chat on turns (chat_id)
  where status in ('running', 'awaiting_answer');
create index turns_provider_idx on turns (provider_id);
