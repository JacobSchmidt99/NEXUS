create table if not exists handoffs (
  request_id text not null references memory_notes(id) on delete cascade,
  user_id text not null references users(id),
  recipient text not null,
  preview text not null default '',
  state text not null,
  sent_at timestamptz not null default now(),
  started_at timestamptz,
  done_at timestamptz,
  blocked_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (request_id, recipient)
);

create index if not exists handoffs_user_updated_idx on handoffs (user_id, updated_at desc);
