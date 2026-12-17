# NEXUS — local foundation (v0.4.2 baseline)

Three-container development preview: static dashboard, FastAPI core, and PostgreSQL/pgvector. No live models, API keys, or paid provider calls. Compose runs `db`, `core`, and `ui` only.

Project notes, handoffs, memory proposals, tasks, and simulation history persist in PostgreSQL. Vector search is not implemented yet. The UI is plain HTML/CSS/JS. A Tauri 2 desktop shell loads the dashboard at `http://127.0.0.1:3000`. Claude can use one configured workspace through an opt-in local MCP server. Feature notes: `UX-PREVIEW.md`, `MCP-PREVIEW.md`, `MEMORY-PROPOSALS.md`, `TASK-CENTER.md`, and `desktop/README.md`. Agent rules: `AGENTS.md`.

Brainstorm simulation (Settings → Advanced settings) runs static templates inside the core. It does not call a workflow service or a model. The previous n8n container and `workflows/brainstorm.json` are removed.

## Windows setup
1. Install and start Docker Desktop with WSL 2 and Linux containers: https://docs.docker.com/desktop/setup/install/windows-install/
2. Clone this private repository, open PowerShell in it, and run `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`. The script writes a random database password and, when missing, a `NEXUS_MASTER_KEY` into `.env`, then starts Compose.
3. Open http://localhost:3000 and create an account. Home is the local hub. New chat uses the selected context, or creates one context when the database is empty. Nothing is seeded for you.

## Troubleshooting
- `docker compose ps` shows service status. `docker compose logs --tail=100 core db ui` shows logs. Refresh the dashboard if it loads before core is ready.
- `docker compose down` stops the stack and keeps the database volume. `docker compose down -v` **permanently deletes** that database. Do not use it for a normal shutdown.
- An `n8n_data` volume from an older checkout is unused and is not mounted. Leave it, or remove that volume by name after confirming it is the old workflow volume. Do not delete `db_data`.
- Keep `.env` secret and back it up with the database. Never commit it. `NEXUS_MASTER_KEY` encrypts saved provider credentials; losing it makes those credentials unreadable. Older `.env` files may still contain `N8N_KEY`; Compose ignores it.
- Port 3000 is bound to loopback. The database and core have no host ports. The `private` network is internal, so those two services have no normal outbound internet path. The UI also joins `localhost_access` so Docker Desktop can publish the loopback port. Image pulls and builds still need internet. Sign-in is required in the browser. Local programs on the machine can still reach the loopback port.

## Verification
`PYTHONPATH=core python -m unittest discover -s tests` runs the Python unit tests. `node --check ui/app.js` and `node tests/test_ui_mock.js` check the UI script. The $0 rule covers model requests made by this application, not electricity, internet, or Docker licensing.

Image tags are major-series tags, not digests. A full Windows runtime pass (Docker, browser, desktop shell, MCP client) is still separate from these unit checks.

## What this tree includes
- **v0.2** manual handoffs for ChatGPT, Claude, and Grok labels. NEXUS prepares a prompt and stores a response the owner pastes back. It does not sign in or call those products. Browser API writes require host `localhost:3000` or `127.0.0.1:3000`, a matching Origin, and the `X-Nexus-Client: nexus-local` marker. That blocks cross-origin browser use and simple DNS rebinding. It is not user authentication.
- **v0.2.1** Tauri 2 Windows shell over the local dashboard. The shell does not stop Docker on close.
- **v0.3** read-only MCP memory for one project id. **v0.3.1** adds opt-in memory proposals; only the owner can approve a note.
- **v0.4** local task queue. The owner queues work; Claude pulls it through opt-in MCP tools; the owner reviews the text result.
- **v0.4.1–v0.4.2** prompt-first home and conversation UI. Saved memory, manual handoffs, static simulation, and extra contexts stay under Settings → Advanced settings.
- **Step-1 cleanup** removes n8n from startup, Compose, and `/api/brainstorm`. Static simulation stays in-process.
- **Accounts** use email, Argon2id passwords, and an HttpOnly session cookie. The cookie is not `Secure` on local HTTP. Set `NEXUS_SECURE_COOKIES=1` and `NEXUS_PUBLIC_ORIGIN=https://your.host` when the same app is later served over HTTPS. State-changing browser requests also send `X-CSRF-Token`. Signup and login are rate limited.
- **Saved credentials** (ChatGPT OAuth token, xAI key, OpenAI key) are encrypted with `NEXUS_MASTER_KEY` and are never returned by the API. Remote MCP clients use a per-user bearer token created in Settings; only its SHA-256 hash is stored, and the token is shown once. Send it to `/mcp`. Local Claude STDIO MCP still uses the configured workspace and does not use that bearer token. The first account on an upgraded local database adopts rows that had no owner.

## Not in this tree
Real streaming chat, the usage governor, provider adapters, and a SQLite migration are later work. This baseline does not add them.

## Blank slate
A fresh database has no sample projects, notes, or suggested prompts. Existing volumes are kept across upgrades. The connections screen is informational. No API credentials are required.
