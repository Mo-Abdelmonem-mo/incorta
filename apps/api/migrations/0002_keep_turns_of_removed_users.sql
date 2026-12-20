-- Turns are the spending record. Removing an account must not erase what it spent, so an
-- account that has turns cannot be removed until that record has been dealt with on purpose.
alter table turns drop constraint turns_owner_id_fkey;
alter table turns add constraint turns_owner_id_fkey foreign key (owner_id) references users (id) on delete restrict;
