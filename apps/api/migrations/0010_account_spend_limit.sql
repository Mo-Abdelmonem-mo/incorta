-- An account's own spending limit, set by an administrator. Null: the account has none, and
-- only the provider limits and an operation's budget apply to it.
--
-- It is counted exactly as the provider limits are: over all time, from what the account's turns
-- are charged against the limits (a turn's charge, or its reservation while it runs, plus the
-- reservations of attempts it gave up on). Like them it is this application's own accounting,
-- which stops new turns from starting; it is not a cap at the provider. It never raises what an
-- account may spend: the provider limits are still checked for every turn.
alter table users add column spend_limit_microusd bigint check (spend_limit_microusd >= 0);
