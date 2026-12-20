-- Sign-in. Only accounts created on the host (`pnpm admin:create`) have an e-mail address and
-- a password; a browser that never signs in keeps its anonymous account.
alter table users add column email text unique check (char_length(email) between 3 and 200);
alter table users add column password_hash text;
alter table users add constraint users_sign_in_complete check ((email is null) = (password_hash is null));

-- What an administrator has changed from the defaults. One row per setting; a missing row
-- means the default. Values are validated by the application before they are stored.
create table settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null
);

-- Instructions an administrator adds to what every agent is told. A version is never edited:
-- a change is a new version, and going back is choosing an older one.
create table prompt_versions (
  version integer generated always as identity primary key,
  body text not null check (char_length(body) between 1 and 8000),
  note text not null default '' check (char_length(note) <= 200),
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now()
);

-- Who changed what in the control center, and every sign-in attempt on an account.
create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id uuid references users (id) on delete set null,
  action text not null,
  target text,
  detail jsonb
);
create index audit_log_at_idx on audit_log (at desc);

-- A playground chat belongs to an administrator and may pin a prompt version to try it out
-- before it is made the active one.
alter table chats add column kind text not null default 'chat' check (kind in ('chat', 'playground'));
alter table chats add column prompt_version integer references prompt_versions (version);

-- Measured on the server clock of the API process.
--   sandbox_ready_ms  from the start of the turn until its sandbox could be used
--   sandbox_created   whether that included creating a new sandbox
--   first_output_ms   from the start of the turn until the first text or reasoning arrived
--   waiting_ms        time the turn spent waiting for the user to answer a question
-- Active time is finished_at - started_at - waiting_ms.
alter table turns add column sandbox_ready_ms integer;
alter table turns add column sandbox_created boolean;
alter table turns add column first_output_ms integer;
alter table turns add column waiting_ms bigint not null default 0;
alter table turns add column prompt_version integer;
create index turns_started_idx on turns (started_at desc);
