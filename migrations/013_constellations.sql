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

-- Move rows out of the shared table so older readers and MCP never see Trash.
create table if not exists sky_trash (
 id text primary key, user_id text references users(id) on delete cascade,
 note jsonb not null, removed timestamptz not null default now()
);
create index if not exists trash_expiry on sky_trash(removed);
create table if not exists sky_audit (
 actor text references users(id) on delete cascade, memory_id text not null,
 action text not null, happened timestamptz not null default now()
);
create index if not exists sky_pages on memory_notes(user_id,created_at desc,id desc);
