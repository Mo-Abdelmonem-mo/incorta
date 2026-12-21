-- Sign-in is required from here on. Accounts with an e-mail address and a password are
-- created by an administrator (regular users) or on the host (administrators).
--
-- Nothing is deleted or reassigned. Accounts from before this change that never had an e-mail
-- address keep their chats and their turns, which stay in the usage figures; no session of
-- theirs is accepted any more and nobody can sign in to them, so their chats are not reachable
-- and are never handed to another account.
alter table users add column disabled_at timestamptz;
