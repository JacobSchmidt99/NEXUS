create table if not exists grok_recent (
  owner_id text references users(id) on delete cascade,
  fingerprint text not null,
  claimed_at timestamptz not null default now(),
  primary key(owner_id, fingerprint)
);
