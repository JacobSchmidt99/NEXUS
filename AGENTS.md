<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## NEXUS Context

This repo (`jacob-schmidt-dev/nexus`) is the hosted Next.js web app companion to Jacob Schmidt's desktop NEXUS repo (`JacobSchmidt99/NEXUS`, FastAPI + Postgres + Electron).

Hosted on Grok Build with public access. NEXUS is an MCP-first Shared Brain: signed-in users manage memories, approvals, and client tokens, and connected AIs call `/mcp` with OAuth or a per-client Bearer token. `SESSION_SECRET` seals session cookies via App Secrets.

- Never commit secrets or `.env` values.
- Never add silent paid fallbacks.
- Keep a blank slate: no demo projects.
- Treat model and user inputs as untrusted data.
- Memories tagged with the exact comma-separated token `for-grok` POST `{memory_id, project_id}` to the Grok Bot routine webhook. Skip dispatch when `source` is `grok-bot` or tags include `handoff-result` or `handoff-completed`. One dispatch per `memory_id`. `GROK_HANDOFF_WEBHOOK_URL` and `GROK_HANDOFF_WEBHOOK_SECRET` stay in server env only; never log or return the secret. Do not backfill existing memories.
- Memories tagged `for-chatgpt` or `for-claude` post only the note ID to NEXUS-Relay PR #1 or #2. Claude also sets PR #2's description to that ID. Skip when `NEXUS_RELAY_GITHUB_TOKEN` is absent and record `skipped`. Never post note text or credentials. No polling or retry loop.

## Verification

Run `npm test` and `npm run build` before finishing and report exact pass/fail counts.

## Lean Execution & Low-Usage Rules

- **Minimal diffs & focused PRs:** Touch only required files. No speculative refactors, formatting churn, or unnecessary dependencies.
- **Targeted reads:** Read only relevant files and line ranges. No full-repo scans or dumping large logs.
- **Script-first & pattern reuse:** Prefer existing scripts and established patterns over new one-off machinery.
- **Verify before finishing:** Run the narrowest relevant check first, then full `npm test` and `npm run build`.
- **Crisp reporting:** Report files changed, the exact verification result, and any real blocker.
