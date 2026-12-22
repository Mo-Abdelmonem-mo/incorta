-- True while the account's password is one that an administrator was shown. Until its owner has
-- replaced it, a session of the account can do nothing else. Accounts that exist already are not
-- asked to change theirs.
alter table users add column password_change_required boolean not null default false;
