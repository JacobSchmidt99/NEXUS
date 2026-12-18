CREATE TABLE IF NOT EXISTS collab_runs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 3000),
  include_notes boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  self_critique boolean NOT NULL DEFAULT false,
  synthesizer_provider text,
  synthesizer_model text,
  synthesis text,
  task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
  task_error text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS collab_runs_user_idx ON collab_runs (user_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS collab_outputs (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES collab_runs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  round_index integer NOT NULL CHECK (round_index BETWEEN 1 AND 3),
  role text NOT NULL CHECK (role IN ('draft', 'critique', 'synthesis')),
  provider text NOT NULL,
  model text,
  status text NOT NULL CHECK (status IN ('ok', 'error', 'skipped')),
  body text,
  error text,
  usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS collab_outputs_run_idx ON collab_outputs (run_id, round_index, created_at);

COMMENT ON TABLE collab_runs IS 'User-owned bounded multi-model collaboration runs.';
COMMENT ON TABLE collab_outputs IS 'Per-round outputs for a user-owned collaboration run.';
