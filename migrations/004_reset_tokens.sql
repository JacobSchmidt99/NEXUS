create table if not exists password_reset_tokens (
  id text primary key,
  user_id text not null references users(id),
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz
);

create index if not exists password_reset_tokens_user_id_idx on password_reset_tokens (user_id);
