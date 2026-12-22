create table if not exists grok_handoff_dispatches (
  memory_id text primary key references memory_notes(id) on delete cascade,
  user_id text not null references users(id),
  project text not null default '',
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists grok_handoff_dispatches_user_id_idx on grok_handoff_dispatches (user_id);
