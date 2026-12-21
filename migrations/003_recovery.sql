alter table users add column if not exists recovery_hash text;
alter table users add column if not exists session_epoch integer not null default 1;
