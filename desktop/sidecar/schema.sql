-- Fresh desktop schema. Matches the current Postgres tables without seed rows.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS projects_user_created_idx ON projects (user_id, created_at);

CREATE TABLE IF NOT EXISTS brainstorm_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  objective TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS brainstorm_sessions_user_idx ON brainstorm_sessions (user_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  body TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS notes_user_project_idx ON notes (user_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  provider TEXT NOT NULL,
  role TEXT NOT NULL,
  objective TEXT NOT NULL,
  prompt TEXT NOT NULL,
  response TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS handoffs_user_project_idx ON handoffs (user_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  source TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 6000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  note_id TEXT REFERENCES notes(id),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS memory_proposals_project_status_idx ON memory_proposals (project_id, status, created_at);
CREATE INDEX IF NOT EXISTS memory_proposals_user_idx ON memory_proposals (user_id, project_id, status, created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  assignee TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'submitted', 'accepted')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  claimed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks (project_id, status, created_at);
CREATE INDEX IF NOT EXISTS tasks_user_project_idx ON tasks (user_id, project_id, status, created_at);

CREATE TABLE IF NOT EXISTS task_submissions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  body TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'returned')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  user_id TEXT REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS task_one_pending_submission_idx
  ON task_submissions (task_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS task_submissions_user_idx ON task_submissions (user_id, task_id);

CREATE TABLE IF NOT EXISTS user_secrets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('chatgpt_oauth', 'xai_api_key', 'openai_api_key')),
  ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, kind)
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS mcp_tokens_user_idx ON mcp_tokens (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS chats_user_created_idx ON chats (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS messages_user_chat_idx ON messages (user_id, chat_id, created_at);

CREATE TABLE IF NOT EXISTS chat_turns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  response TEXT NOT NULL,
  usage TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS chat_turns_project_idx ON chat_turns (project_id, created_at);
CREATE INDEX IF NOT EXISTS chat_turns_user_idx ON chat_turns (user_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS provider_usage (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  provider TEXT NOT NULL,
  billing TEXT NOT NULL CHECK (billing IN ('byok', 'chatgpt_plan')),
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_usd TEXT NOT NULL DEFAULT '0',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS provider_usage_created_idx ON provider_usage (created_at);
CREATE INDEX IF NOT EXISTS provider_usage_user_idx ON provider_usage (user_id, created_at);

CREATE TABLE IF NOT EXISTS collab_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 3000),
  include_notes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  self_critique INTEGER NOT NULL DEFAULT 0,
  synthesizer_provider TEXT,
  synthesizer_model TEXT,
  synthesis TEXT,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  task_error TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS collab_runs_user_idx ON collab_runs (user_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS collab_outputs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES collab_runs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  round_index INTEGER NOT NULL CHECK (round_index BETWEEN 1 AND 3),
  role TEXT NOT NULL CHECK (role IN ('draft', 'critique', 'synthesis')),
  provider TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'skipped')),
  body TEXT,
  error TEXT,
  usage TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS collab_outputs_run_idx ON collab_outputs (run_id, round_index, created_at);
