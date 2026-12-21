alter table mcp_tokens add column if not exists last_used_at timestamptz;
alter table oauth_tokens add column if not exists last_used_at timestamptz;
