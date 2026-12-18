# NEXUS — local workspace

Three-container local app: static dashboard, FastAPI core, and PostgreSQL/pgvector. Compose runs `db`, `core`, and `ui`. A Tauri shell can load the dashboard at `http://127.0.0.1:3000`. Claude can use one configured workspace through an opt-in local MCP server.

Live models are optional and explicit. The primary path is **Sign in with ChatGPT**, which uses the person's ChatGPT plan when they grant `chatgpt.tokens.use.direct` ($0 extra API spend). Optional **bring-your-own keys** for xAI Grok and the OpenAI API are off until a key is saved, and a hard daily cap blocks those calls before they are sent. Nothing falls through from one provider to another.

Each person signs in to NEXUS with an email and password. Project notes, handoffs, memory proposals, tasks, chat replies, and spend rows are stored per account. ChatGPT tokens and API keys are encrypted in Postgres with `NEXUS_MASTER_KEY` and are never returned to the browser. Vector search is not implemented. The UI is plain HTML/CSS/JS. Feature notes: `UX-PREVIEW.md`, `MCP-PREVIEW.md`, `MEMORY-PROPOSALS.md`, `TASK-CENTER.md`, and `desktop/README.md`. Agent rules: `AGENTS.md`.

Brainstorm simulation (Settings → Advanced settings) still runs static templates inside the core. It does not call a model. Live multi-model collaboration is a separate action in the conversation composer.

## Windows setup
1. Install and start Docker Desktop with WSL 2 and Linux containers: https://docs.docker.com/desktop/setup/install/windows-install/
2. Clone this repository, open PowerShell in it, and run `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`. The script writes a random database password and, when missing, `NEXUS_MASTER_KEY` into `.env`, then starts Compose.
3. Open http://127.0.0.1:3000 and create an account. Home is the local hub. New chat uses the selected context, or creates one context when the database is empty. Nothing is seeded for you.

Use `127.0.0.1`, not `localhost`, when you sign in with ChatGPT. The OAuth callback is fixed to `http://127.0.0.1:3000/api/auth/chatgpt/callback`.

## Accounts
Sign-up, sign-in, sign-out, and the session check are `/auth/signup`, `/auth/login`, `/auth/logout`, and `/auth/me`. Passwords use Argon2id. The session cookie is HttpOnly and SameSite=Lax. It is not marked Secure on local HTTP. Set `NEXUS_SECURE_COOKIES=1` and `NEXUS_PUBLIC_ORIGIN=https://your.host` when the same app is served over HTTPS. State-changing browser requests also send `X-CSRF-Token`. Signup and login are rate limited.

The first account on an upgraded local database adopts rows that had no owner. A second account cannot read or change the first account's workspaces, notes, chats, or provider connection.

Remote MCP clients use a per-user bearer token created in Settings. Only its SHA-256 hash is stored, and the token is shown once. Send it to `/mcp`. Local Claude STDIO MCP still uses the configured workspace.

## Sign in with ChatGPT
1. Start the stack, create a NEXUS account, and open http://127.0.0.1:3000.
2. Settings → **Continue with ChatGPT**. The core starts the loopback OAuth flow (PKCE, `state`, `nonce`) and the browser goes to OpenAI. Tokens never come back to the page.
3. Approve access for NEXUS, including ChatGPT plan usage if you want model calls on your plan. The connection is stored encrypted for that NEXUS account.
4. A green **Using ChatGPT plan** badge means plan usage is on and that provider is selected. **Manage usage** opens ChatGPT settings: https://chatgpt.com/#settings
5. Pick a model from the connected profile and send a prompt. The reply streams token by token into the chat. **All LLMs** streams each ready provider into its own card at the same time and still queues Claude. Approved memory notes are included only when **Include approved memory** is checked. The finished reply is stored locally. **Propose memory note** creates a suggestion; it is not memory until you approve it. A granted ChatGPT plan is selected automatically, so the next message can go out without another Settings step.
6. Disconnect revokes the refresh token when OpenAI is reachable, then deletes the encrypted access and refresh tokens for that account.

If plan usage was not granted, NEXUS keeps the sign-in but will not call the model with that account. Choose **Enable plan usage** or select a saved API key. NEXUS does not switch to an API key on its own. A plan limit tells you to use Manage usage and does not send the prompt to a key.

The desktop shell opens `https://auth.openai.com` and `https://chatgpt.com` in the system browser. Finish sign-in there, then refresh the desktop window.

## Optional API keys and the spend cap
Settings can store an xAI key and an OpenAI key for the signed-in account. The dashboard only shows **Configured** or **Not configured**. Keys are not returned to the page.

- xAI calls `https://api.x.ai/v1/chat/completions`. The picker starts with `grok-4.7` ($2 / 1M input, $6 / 1M output) and `grok-4.3` ($1.25 / 1M input, $2.50 / 1M output).
- OpenAI key calls `https://api.openai.com/v1/responses`. Only models with a local list price can be selected.

The cap defaults to **$1.00 per day** of estimated BYOK spend (`NEXUS_BYOK_DAILY_USD_CAP`). Each paid request also stops at `NEXUS_MAX_OUTPUT_TOKENS` (default 1024, maximum 8192). NEXUS estimates the worst case from the prompt and that output limit and, if today's total plus that estimate would pass the cap, it does not call the API. The cap is counted per account. ChatGPT plan calls are recorded as $0 extra and do not consume the cap. The hub shows today's and this month's estimated API spend against the cap. Estimates use short-context list rates; they are not the provider's invoice.

The active provider sits in Settings under **AI connections**, and the same choice is the **Send to** control in the composer. With none selected, the composer keeps the Claude MCP queue and does not call a model. Live replies use a streaming route; nginx turns proxy buffering off for that route so tokens reach the browser as they arrive. The original JSON chat route remains for older callers.

## Multi-model collaboration
**Collaborate** in a conversation runs a fixed three-round workflow on the live models chosen with **Send to**:

1. **Draft** — each ready live model answers the prompt.
2. **Critique** — each model reads the other drafts and names gaps, disagreements, and improvements. With only one live model, this round is a labeled self-critique.
3. **Final synthesis** — one participating model writes a consolidated answer. The card names that provider and model.

ChatGPT plan calls stay at $0 extra API spend and do not send `max_output_tokens`. API-key calls check the daily cap before they are sent. If one model fails or hits the cap, its card shows the error and the others continue. Cancel stops the run between calls. When Send to is All LLMs, Claude is queued and does not join the live rounds. Runs are stored for the signed-in account and workspace. **Propose memory from synthesis** creates a suggestion; it is not saved memory until you approve it. Approved memory is included only when **Include approved memory** is checked.

## Troubleshooting
- `docker compose ps` shows service status. `docker compose logs --tail=100 core db ui` shows logs. Core runs without access logs so authorization codes are not written there. Refresh the dashboard if it loads before core is ready.
- `docker compose down` stops the stack and keeps the database. `docker compose down -v` **permanently deletes** it. Do not use it for a normal shutdown.
- An `n8n_data` volume from an older checkout is unused and is not mounted. Leave it, or remove that volume by name after confirming it is the old workflow volume. Do not delete `db_data`.
- Keep `.env` secret and back it up with the database. Never commit it. `NEXUS_MASTER_KEY` decrypts saved provider credentials; losing it makes those credentials unreadable.
- Port 3000 is bound to loopback. The database and core have no host ports. The database stays on the internal network. Core also joins an egress network so an explicit sign-in or model call can reach OpenAI or xAI. The UI joins `localhost_access` so Docker Desktop can publish the loopback port. Local programs on the machine can still reach the loopback port.

## Verification
`PYTHONPATH=core python -m unittest discover -s tests -v` runs the Python unit tests. `node --check ui/app.js` and `node tests/test_ui_mock.js` check the UI script. These tests mock the OAuth and model HTTP calls. They do not contact OpenAI or xAI.

Image tags are major-series tags, not digests. A full Windows runtime pass (Docker, browser, desktop shell, MCP client, and a real ChatGPT sign-in) is still separate from these unit checks.

## What this tree includes
- **v0.2** manual handoffs for ChatGPT, Claude, and Grok labels. Browser API writes require host `localhost:3000` or `127.0.0.1:3000`, a matching Origin, and the `X-Nexus-Client: nexus-local` marker.
- **v0.2.1** Tauri 2 Windows shell over the local dashboard. The shell does not stop Docker on close.
- **v0.3** read-only MCP memory for one project id. **v0.3.1** adds opt-in memory proposals; only the owner can approve a note.
- **v0.4** local task queue. The owner queues work; Claude pulls it through opt-in MCP tools; the owner reviews the text result.
- **v0.4.1–v0.4.2** prompt-first home and conversation UI. Saved memory, manual handoffs, static simulation, and extra contexts stay under Settings → Advanced settings.
- **Step 1** removes n8n from startup, Compose, and `/api/brainstorm`. Static simulation stays in-process.
- **Step 2** adds Sign in with ChatGPT, optional capped API keys, and explicit model calls from the composer. Memory writes stay approval-gated. The MCP queue remains when no live provider is selected.
- **Accounts** add email sign-in, per-user ownership, encrypted provider credentials, and revocable remote MCP tokens.
- **Collaboration** runs a bounded Draft, Critique, and Synthesize pass across the selected live models and stores it for that account and workspace.

## Blank slate
A fresh database has no sample projects, notes, or suggested prompts. Existing volumes are kept across upgrades. No API key is required to open the app.
