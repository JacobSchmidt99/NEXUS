alter table dispatch_jobs add column if not exists answered_at timestamptz;
create table if not exists sky_pauses (
 user_id text references users(id) on delete cascade, agent text, primary key(user_id,agent)
);
create or replace function pause_after_reset() returns trigger language plpgsql as $$
begin
 insert into sky_pauses(user_id,agent)
 select new.id, unnest(array['claude','codex','chatgpt','grok']) on conflict do nothing;
 return new;
end $$;
drop trigger if exists sky_reset on users;
create trigger sky_reset after update of password_hash on users for each row
when (old.password_hash is distinct from new.password_hash) execute function pause_after_reset();

-- Keep the delivery FK and any in-flight receipt until final expiry.
alter table memory_notes add column if not exists trashed_at timestamptz;
create or replace view active_memories as select * from memory_notes where trashed_at is null;
create index if not exists trash_expiry on memory_notes(user_id,trashed_at) where trashed_at is not null;
create table if not exists sky_audit (
 actor text references users(id) on delete cascade, memory_id text not null,
 action text not null, happened timestamptz not null default now()
);
create index if not exists sky_pages on memory_notes(user_id,created_at desc,id desc);

-- Session-independent expiration: on the next write also purge expired notes
-- belonging to the writer, without provisioning a scheduler.
create or replace function expire_user_trash() returns trigger language plpgsql as $$
begin
 delete from memory_notes where user_id=new.user_id and trashed_at <= now()-interval '30 days';
 return new;
end $$;
drop trigger if exists sky_purge on memory_notes;
create trigger sky_purge after insert on memory_notes for each row execute function expire_user_trash();
