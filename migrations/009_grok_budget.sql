create table if not exists grok_handoff_budget (
  user_id text primary key references users(id) on delete cascade,
  window_start timestamptz not null,
  used integer not null
);
