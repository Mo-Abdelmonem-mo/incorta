-- Two different amounts were stored in one column. They are now separate:
--   usage_cost_microusd   what the reported token usage costs at the price table. It is
--                         derived from numbers the agent reports from inside the sandbox.
--   charged_microusd      what is counted against the provider's spending limit. Never less
--                         than the reservation once anything may have been sent.
-- Neither is a provider invoice.
alter table turns rename column cost_microusd to charged_microusd;
alter table turns add column usage_cost_microusd bigint;

-- Files a user attaches to a message. They wait here until the message is sent, then are
-- copied into the chat's sandbox. Stored in the database so they survive restarts and are
-- removed with their chat.
create table attachments (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references chats (id) on delete cascade,
  owner_id uuid not null references users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  media_type text not null check (char_length(media_type) between 1 and 200),
  size integer not null check (size > 0),
  data bytea not null,
  -- Null until the attachment is sent with a message. An attachment is sent at most once.
  message_id text,
  created_at timestamptz not null default now()
);
create index attachments_chat_idx on attachments (chat_id, message_id);
