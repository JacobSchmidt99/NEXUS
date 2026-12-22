create table if not exists dispatch_jobs (
 id text primary key, owner_id text not null references users(id), proposer text not null,
 request_key text not null, project text not null, agent text not null, prompt text not null,
 state text not null, run text, result text, deadline timestamptz, created timestamptz default now(),
 session_id text, session_url text, unique(owner_id, proposer, request_key)
);
create unique index if not exists dispatch_slot on dispatch_jobs(owner_id,agent)
 where state in ('running','uncertain','expired','stopping');
create index if not exists dispatch_pending on dispatch_jobs(owner_id,state,created);
create table if not exists dispatch_control (
 owner_id text primary key references users(id), paused boolean default false,
 seen timestamptz, claude_after timestamptz
);
create table if not exists dispatch_limits (
 owner_id text references users(id), bucket text, since timestamptz, used int,
 primary key(owner_id,bucket)
);
