alter table users add column if not exists auto_approve boolean not null default false;

alter table memory_notes add column if not exists kind text not null default 'fact';
alter table memory_notes add column if not exists project text not null default '';
alter table memory_notes add column if not exists tags text not null default '';
alter table memory_notes add column if not exists source text not null default 'manual';
alter table memory_notes add column if not exists updated_at timestamptz not null default now();

alter table memory_proposals add column if not exists kind text not null default 'fact';
alter table memory_proposals add column if not exists project text not null default '';
alter table memory_proposals add column if not exists tags text not null default '';

alter table mcp_tokens add column if not exists token_prefix text not null default '';

create table if not exists oauth_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris text not null,
  created_at timestamptz not null default now()
);

create table if not exists oauth_codes (
  code_hash text primary key,
  client_id text not null references oauth_clients(client_id),
  user_id text not null references users(id),
  redirect_uri text not null,
  code_challenge text not null,
  scope text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table if not exists oauth_tokens (
  id text primary key,
  user_id text not null references users(id),
  client_id text not null references oauth_clients(client_id),
  access_hash text not null unique,
  refresh_hash text unique,
  scope text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create index if not exists oauth_tokens_user_id_idx on oauth_tokens (user_id);
create index if not exists memory_notes_user_project_idx on memory_notes (user_id, project);
