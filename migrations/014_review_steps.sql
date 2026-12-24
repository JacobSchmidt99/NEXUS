-- Preserve the original authorization across refreshes. Separate logins stay separate.
alter table oauth_tokens add column if not exists connection_id text;

create or replace view active_review_connections as
  select user_id, 'mcp:'||id as connection_id from mcp_tokens where revoked_at is null
  union all
  select user_id, 'oauth:'||coalesce(connection_id,id) from oauth_tokens
    where revoked_at is null and (expires_at>now() or refresh_hash is not null);

-- One explicitly opened review per brief. Only the server issues step IDs.
create table if not exists review_steps (
  owner_id text not null references users(id) on delete cascade,
  brief_id text not null,
  step integer not null check (step between 0 and 3),
  ticket text primary key,
  connection_id text not null,
  state text not null check (state in ('open','used','final','blocked','closed','revoked')),
  created timestamptz not null default now(),
  unique(owner_id,brief_id,step)
);

-- Restoring a note must never restore permission to run its old review.
create or replace function revoke_changed_review() returns trigger language plpgsql as $$
begin
  if TG_OP = 'UPDATE' then
    if old.body is not distinct from new.body and old.project is not distinct from new.project
       and old.trashed_at is not distinct from new.trashed_at then return null; end if;
  end if;
  with revoked as (
    update review_steps set state='revoked'
    where owner_id=old.user_id and (brief_id=old.id or ticket=old.id)
      and state not in ('closed','revoked') returning ticket
  )
  update dispatch_jobs set state='cancelled'
  where owner_id=old.user_id and proposer='grok' and agent='codex' and state='queued'
    and request_key in (select 'review:'||ticket from revoked);
  return null;
end $$;
drop trigger if exists revoke_changed_review on memory_notes;
create trigger revoke_changed_review after update of body,project,trashed_at or delete
  on memory_notes for each row execute function revoke_changed_review();
