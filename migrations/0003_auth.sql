-- Idempotent Step 3 schema.
-- Fresh databases and existing local volumes both run this file on core startup.
-- projects are workspaces. notes are memory notes. memory_proposals are proposals.
-- The old brainstorm "sessions" table is renamed so "sessions" can store login sessions.

CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'objective'
  ) THEN
    ALTER TABLE sessions RENAME TO brainstorm_sessions;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brainstorm_sessions (
  id uuid PRIMARY KEY,
  project_id uuid REFERENCES projects(id),
  objective text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notes (
  id uuid PRIMARY KEY,
  project_id uuid REFERENCES projects(id),
  body text NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS handoffs (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  provider text NOT NULL,
  role text NOT NULL,
  objective text NOT NULL,
  prompt text NOT NULL,
  response text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE TABLE IF NOT EXISTS memory_proposals (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  source text NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 6000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  note_id uuid REFERENCES notes(id)
);

CREATE INDEX IF NOT EXISTS memory_proposals_project_status_idx
  ON memory_proposals (project_id, status, created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  title text NOT NULL,
  objective text NOT NULL,
  assignee text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'submitted', 'accepted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks (project_id, status, created_at);

CREATE TABLE IF NOT EXISTS task_submissions (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  body text NOT NULL,
  source text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'returned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS task_one_pending_submission_idx
  ON task_submissions (task_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  csrf_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

CREATE TABLE IF NOT EXISTS user_secrets (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('chatgpt_oauth', 'xai_api_key', 'openai_api_key')),
  ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind)
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_used_at timestamptz
);

CREATE INDEX IF NOT EXISTS mcp_tokens_user_idx ON mcp_tokens (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chats (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chats_user_created_idx ON chats (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_user_chat_idx ON messages (user_id, chat_id, created_at);

ALTER TABLE projects ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE brainstorm_sessions ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE notes ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE memory_proposals ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);

CREATE INDEX IF NOT EXISTS projects_user_created_idx ON projects (user_id, created_at);
CREATE INDEX IF NOT EXISTS brainstorm_sessions_user_idx ON brainstorm_sessions (user_id, project_id, created_at);
CREATE INDEX IF NOT EXISTS notes_user_project_idx ON notes (user_id, project_id, created_at);
CREATE INDEX IF NOT EXISTS handoffs_user_project_idx ON handoffs (user_id, project_id, created_at);
CREATE INDEX IF NOT EXISTS memory_proposals_user_idx ON memory_proposals (user_id, project_id, status, created_at);
CREATE INDEX IF NOT EXISTS tasks_user_project_idx ON tasks (user_id, project_id, status, created_at);
CREATE INDEX IF NOT EXISTS task_submissions_user_idx ON task_submissions (user_id, task_id);

CREATE TABLE IF NOT EXISTS chat_turns (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  provider text NOT NULL,
  model text NOT NULL,
  prompt text NOT NULL,
  response text NOT NULL,
  usage jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_turns_project_idx ON chat_turns (project_id, created_at);

CREATE TABLE IF NOT EXISTS provider_usage (
  id uuid PRIMARY KEY,
  project_id uuid REFERENCES projects(id),
  provider text NOT NULL,
  billing text NOT NULL CHECK (billing IN ('byok', 'chatgpt_plan')),
  model text NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  estimated_usd numeric(14,6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS provider_usage_created_idx ON provider_usage (created_at);

ALTER TABLE chat_turns ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE provider_usage ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
CREATE INDEX IF NOT EXISTS chat_turns_user_idx ON chat_turns (user_id, project_id, created_at);
CREATE INDEX IF NOT EXISTS provider_usage_user_idx ON provider_usage (user_id, created_at);

COMMENT ON TABLE projects IS 'User-owned workspaces.';
COMMENT ON TABLE notes IS 'User-owned memory notes.';
COMMENT ON TABLE memory_proposals IS 'User-owned memory proposals.';
COMMENT ON TABLE tasks IS 'User-owned tasks.';
COMMENT ON TABLE chats IS 'User-owned conversations.';
COMMENT ON TABLE messages IS 'User-owned conversation messages.';
COMMENT ON TABLE user_secrets IS 'Encrypted provider tokens and API keys. Ciphertext only.';
COMMENT ON TABLE mcp_tokens IS 'SHA-256 hashes of per-user remote MCP bearer tokens.';
COMMENT ON TABLE sessions IS 'SHA-256 hashes of browser session cookies.';
