-- Browsers an account has signed in from with the right password. A browser that shows one of
-- these has its failed sign-ins counted on their own, so that strangers who use up the account's
-- limit from many addresses do not keep its owner out. A row is not a session and opens nothing.
-- Only a hash of the cookie value is stored, as for sessions.
create table sign_in_devices (
  token_hash bytea primary key,
  user_id uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sign_in_devices_user_idx on sign_in_devices (user_id, created_at desc);

-- A new password, whoever set it, and disabling an account make every browser a stranger again.
-- Done here and not by each caller, so that no way of changing a password can leave them behind.
create function forget_sign_in_devices() returns trigger language plpgsql as $$
begin
  delete from sign_in_devices where user_id = new.id;
  return null;
end $$;
create trigger users_sign_in_devices_forgotten after update on users
  for each row
  when (new.password_hash is distinct from old.password_hash or (new.disabled_at is not null and old.disabled_at is null))
  execute function forget_sign_in_devices();
