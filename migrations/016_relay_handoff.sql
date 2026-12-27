alter table handoffs add column if not exists relay_status text;

create table if not exists relay_handoff_dispatches (
  memory_id text not null references memory_notes(id) on delete cascade,
  recipient text not null,
  user_id text not null references users(id),
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (memory_id, recipient)
);
