-- Skills an administrator has approved for agents. A skill is a name with versions; a version
-- is never edited. `active_version` is the one agents get; going back is choosing an older one.
create table skills (
  name text primary key check (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(name) <= 64),
  enabled boolean not null default false,
  active_version integer,
  -- Agents the skill may be given to, by catalog id.
  agents text[] not null default '{}',
  -- Given on every turn of a compatible agent, whatever the message says.
  always_on boolean not null default false,
  -- Task categories that activate it (ids of skill_categories).
  categories text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table skill_versions (
  skill_name text not null references skills (name) on delete cascade,
  version integer not null check (version > 0),
  description text not null check (char_length(description) between 1 and 1024),
  -- The body of SKILL.md, without its front matter.
  content text not null,
  -- Supporting text files: [{ "path", "content", "sha256", "bytes" }].
  files jsonb not null default '[]',
  -- SHA-256 over the name, description, body and every file, in a fixed order.
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  bytes integer not null check (bytes >= 0),
  note text not null default '' check (char_length(note) <= 200),
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (skill_name, version)
);
alter table skills add constraint skills_active_version_exists
  foreign key (name, active_version) references skill_versions (skill_name, version);

-- What a message is about, decided by keywords an administrator maintains. No model is asked.
create table skill_categories (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(id) <= 40),
  label text not null check (char_length(label) between 1 and 80),
  keywords text[] not null default '{}'
);
insert into skill_categories (id, label, keywords) values
  ('interface-design', 'Interface and design',
   array['ui', 'ux', 'interface', 'design', 'frontend', 'front-end', 'css', 'layout', 'landing page', 'dashboard', 'web page', 'website', 'component', 'responsive', 'accessibility', 'typography', 'colour', 'color', 'style', 'theme']);

-- What a turn was asked to run and what it ran.
--   operation           which routed operation it was: a user's chat or a control-center trial
--   requested_model_id  the chat's model when another one answered; null when they are the same
--   abandoned_microusd  reservations of earlier attempts of this turn that reached the provider
--   runtime             the settings in effect and the skills given: names, versions and numbers,
--                       never a credential and never prompt text
alter table turns add column operation text not null default 'chat' check (operation in ('chat', 'playground'));
update turns set operation = 'playground' from chats where chats.id = turns.chat_id and chats.kind = 'playground';
alter table turns add column requested_model_id text;
alter table turns add column abandoned_microusd bigint not null default 0 check (abandoned_microusd >= 0);
alter table turns add column runtime jsonb;

-- The profile a chat was started from, if any: its effort and output limit apply to the chat's turns.
alter table chats add column profile_id text check (profile_id in ('fast', 'balanced', 'quality', 'economy'));
