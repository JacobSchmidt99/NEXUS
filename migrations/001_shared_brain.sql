create table if not exists users (
  id text primary key,
  email text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists workspaces (
  id text primary key,
  user_id text not null references users(id),
  name text not null,
  created_at timestamptz not null default now()
);

create index if not exists workspaces_user_id_idx on workspaces (user_id);

create table if not exists conversations (
  id text primary key,
  user_id text not null references users(id),
  workspace_id text not null references workspaces(id),
  title text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists conversations_user_id_idx on conversations (user_id);

create table if not exists messages (
  id text primary key,
  conversation_id text not null references conversations(id),
  user_id text not null references users(id),
  role text not null,
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists messages_conversation_id_idx on messages (conversation_id);

create table if not exists connections (
  user_id text not null references users(id),
  provider text not null,
  secret text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

create table if not exists memory_notes (
  id text primary key,
  user_id text not null references users(id),
  body text not null,
  created_at timestamptz not null default now()
);

create index if not exists memory_notes_user_id_idx on memory_notes (user_id);

create table if not exists memory_proposals (
  id text primary key,
  user_id text not null references users(id),
  body text not null,
  source text not null,
  status text not null,
  created_at timestamptz not null default now()
);

create index if not exists memory_proposals_user_id_idx on memory_proposals (user_id);

create table if not exists mcp_tokens (
  id text primary key,
  user_id text not null references users(id),
  name text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists mcp_tokens_user_id_idx on mcp_tokens (user_id);
