-- One explicitly opened review per brief. Only the server issues step IDs.
create table if not exists review_steps (
  owner_id text not null references users(id) on delete cascade,
  brief_id text not null,
  step integer not null check (step between 0 and 3),
  ticket text primary key,
  state text not null check (state in ('open','used','final','blocked','closed')),
  created timestamptz not null default now(),
  unique(owner_id,brief_id,step)
);
