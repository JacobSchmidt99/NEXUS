# NEXUS v0.1.1 — local foundation

A four-container development preview: static dashboard, FastAPI core, PostgreSQL/pgvector and n8n. No live models, API keys, or paid provider calls. The brainstorming workflow returns role-specific static templates, not actual AI output. Project notes and run history persist in PostgreSQL; vector search is not yet implemented. n8n uses its own persistent SQLite volume. The lightweight UI is plain HTML/CSS/JS rather than React in this milestone.

## Windows setup
1. Install/start Docker Desktop with WSL 2 and Linux containers: https://docs.docker.com/desktop/setup/install/windows-install/
2. Clone this private repository (or download and extract its ZIP), open PowerShell in it, and run `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`. This applies only to the launched process. The script generates random local secrets once and starts Compose.
3. Open http://localhost:5678 and create your local n8n owner account. Import `workflows/brainstorm.json` using the editor's Import from File action. Name the workflow `NEXUS | Core | Brainstorm`, then save and publish it (activate on older versions). This is a one-time manual step. The production webhook must be `/webhook/nexus-brainstorm`.
4. Open http://localhost:3000. Select Get started, review provider connection status, continue to the workspace, and create a workspace of your choice. Enter an objective and click Run simulation. Expect three static agent perspectives, consensus and 0 provider calls. Refresh to verify history persists. Add a shared-memory note or workspace.

## Troubleshooting
- `docker compose ps` shows service status. `docker compose logs --tail=100 core n8n db ui` shows logs. If dashboard loads before core, refresh after core is ready.
- A 503 on Run simulation usually means the workflow isn't published or n8n isn't ready. Check the production webhook path and logs.
- `docker compose down` stops the stack without deleting volumes. `docker compose down -v` **permanently deletes** both databases; do not use for routine shutdown.
- Keep `.env` secret and back it up securely alongside database backups. Never commit it.
- Ports 3000 and 5678 bind only to loopback; database/core have no host ports. The internal network isolates the database and core from normal outbound internet access. The UI and n8n additionally join `localhost_access`, a bridge network needed for host port publishing on Docker Desktop. These two containers can have outbound network access; the supplied simulation does not call external AI providers. Image downloads/builds still need internet. Do not expose this prototype to other users or the internet: the dashboard has no authentication yet. Local programs can access it. n8n editor is an administrator interface; do not add credentials or arbitrary workflows.

## Verification and limits
`PYTHONPATH=core python -m unittest discover -s tests` runs the policy tests on a machine with Python. `node --check ui/app.js` checks browser script syntax. The initial Windows pilot was user-validated on 2026-12-15 (Docker Desktop 4.103.0): all four services started, both loopback pages loaded after the network fix, the workflow returned static responses and 0 provider calls, and saved data survived a Compose down/up. Fresh-download regression testing, resource measurement, and remaining security/accessibility checks are pending (issue #1). Image tags are major-series tags, not immutable digests; pin verified versions/digests before release. The $0 policy covers model requests made by the supplied application, not electricity, internet, or Docker licensing.

## Product roadmap
Next: authentication, workspace boundaries, durable task queue, audit events, structured decisions, memory retrieval, replaceable workflow interface, provider adapters with official entitlement verification, conservative usage budgets, cancellation and security tests. No subscription automation until provider-specific permissions and overage controls are verified. Review n8n commercial licensing before distributing or hosting a product with it: https://docs.n8n.io/sustainable-use-license/ .

## v0.1.1 visual pilot
The hub features a procedural animated white star, approximately 30 FPS, with a pause control and reduced-motion support. Animation stops when hidden. No sample projects are seeded on a fresh database. Existing databases are preserved (including any previously seeded sample project). The connections screen is informational, not a live sign-in. No local models, live provider calls, or API credentials are required. The n8n workflow import remains manual.

## v0.2.0-dev — manual agent handoffs (development branch)

This preview retains the v0.1.1 Docker setup, simulation workflow, existing workspaces and notes. It adds an Agent handoffs panel. Choose ChatGPT, Claude or Grok as a label, set a role and objective, and optionally include recent owner-saved notes from the selected project. Prepare the prompt, review its snapshot, copy it to your own AI app, and paste the reply back. NEXUS never automatically contacts a provider or authenticates to its account. Responses are user-imported, not independently verified, and excluded from future prompt packs unless the user explicitly reviews and saves an excerpt as a memory note.

The API records the prompt, provider label, role, objective, imported response and timestamps in a new `handoffs` table on startup. It does not change existing tables or delete data. Manual handoffs work independently of the n8n workflow; simulation continues using n8n.

API browser guard: host must be localhost:3000 or 127.0.0.1:3000; POSTs require the matching Origin and an X-Nexus-Client marker. This is a defense against browser cross-origin and DNS rebinding abuse, not user authentication. The n8n admin surface, local processes and any automated provider dispatch require further security work. Keep the stack private. Manual use consumes the provider's ordinary account allowance and is subject to provider billing settings outside NEXUS; NEXUS itself makes no external AI calls in this preview.

### Upgrade and test
Use the existing installation folder to retain its .env and Compose volumes. Back up important data and the old source first. Overlay the branch's source files (but do not replace .env or delete volumes), then run `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`. Refresh http://localhost:3000. No additional provider setup or n8n reimport is needed if the existing workflow is published.

- Check existing project, note and simulation history.
- Create a handoff without notes, inspect prompt, copy and paste a real or dummy response, save and refresh.
- Review the response as a note; save it explicitly. Create a new handoff with notes checked and verify the note is included; check that it is omitted when unchecked. Switch projects and verify context never crosses projects.
- Restart with `docker compose down` and `docker compose up -d`, then confirm the handoffs remain.
- Verify the simulated brainstorm still runs and reports zero provider calls.
- Test the loopback guard (POST without the custom header, mismatched Origin) and verify the legitimate UI still works.

Local checks before draft PR: Python syntax, 13 policy/prompt/host-guard unit tests and JS syntax. Docker, real database and browser runtime checks are pending on Windows. Standalone desktop shell and provider MCP integrations are later milestones; no external providers were invoked in developing this feature.
