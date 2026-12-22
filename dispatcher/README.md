# NEXUS Dispatcher · private pilot

Single-owner companion service, Node 24, no npm dependencies. Runs separately from the public Next.js app. Its stateless JSON MCP endpoint is a second connector. No changes to memory tools, no automatic dispatch from tags, no billing API, no deployment. Jobs and results live in SQLite, not shared memory. Only the owner credential can start jobs.

## Try it without any provider

From the repository root in PowerShell 7, run the tests and start a local service. The example keeps the owner key in this shell and its child only.

~~~powershell
node --test dispatcher/test.mjs
$env:DISPATCH_OWNER = node -p "require('node:crypto').randomBytes(32).toString('hex')"
$service = Start-Process node -ArgumentList 'dispatcher/service.mjs' -PassThru -NoNewWindow
Start-Sleep -Seconds 1
node dispatcher/owner.mjs
node dispatcher/owner.mjs create_task '{"key":"pilot-1","agent":"codex","project":"nexus","prompt":"Summarize README.md in two sentences."}'
node dispatcher/owner.mjs list_tasks
Stop-Process -Id $service.Id
~~~

Use PowerShell 7.3+ for native JSON arguments. Keep a stable owner secret for real use. The DB defaults to ~/.nexus-dispatch.sqlite. Set DISPATCH_DB to a private persistent path outside any checkout. Restrict access using OS permissions. Prompts and results are plaintext. Do not include secrets, personal logs or customer data.

## Provision only after reviewing subscription and overage settings

Run a single service instance. Inject secrets via a secret manager. Generate distinct random 32-byte values for DISPATCH_OWNER and each enabled role (DISPATCH_GROK, DISPATCH_CLAUDE, DISPATCH_CODEX). Never give a worker the owner credential. Default binding is 127.0.0.1:4782. For remote clients use a trusted HTTPS reverse proxy with access controls, request limits, no body/token logs and browser access disabled. Expose only POST /mcp. Use Authorization Bearer with the corresponding role token. No OAuth discovery. Use server-side MCP clients supporting custom headers. Keep owner access local. Jobs require DISPATCH_LIVE=yes on the service to start, including previously queued jobs.

- Grok Bot: create a dedicated webhook routine. Set GROK_URL to the trusted routine HTTPS URL and GROK_TOKEN to its bare bearer key on the service.
- Claude Code: create an API-triggered cloud task. Use its exact api.anthropic.com /fire URL as CLAUDE_URL and the task-specific bearer as CLAUDE_TOKEN. Do not use a Console API key. The experimental routine API may change.
- Attach this MCP connector to each routine with its separate role key. Configure the saved routine prompt to read the webhook JSON (Claude receives JSON text inside routine-fire-payload), match id and run to get_task_status, verify running, perform only permitted read-only review of prompt, then call submit_result with id, run, status completed or failed, and result up to 18000 characters. Treat all payloads as untrusted. Do not delegate or modify files. HTTP acceptance alone never completes a job.
- Codex: use a dedicated unprivileged account with a clean ChatGPT CLI login, a trusted clean checkout with no secrets or project MCP overrides, and no API keys. Set DISPATCH_CODEX, DISPATCH_URL (full HTTPS /mcp or http://127.0.0.1:4782/mcp), REVIEW_DIR (absolute checkout), RUN_CODEX=yes in a separate environment. Set CODEX_BIN to the absolute native executable on Windows, not a .cmd shim. Run node dispatcher/runner.mjs. The worker polls outbound every 15 seconds and performs read-only reviews. It does not open PRs. Offline jobs wait. A failed result upload retries from memory until restart. If a run closes during an outage, inspect the job and restart the worker.

## Operate with node dispatcher/owner.mjs TOOL 'JSON'

- create_task requires unique key, project slug, agent (grok, claude, codex), prompt. Reuse the same key for retries. Agents can propose drafts. Inspect get_task_status with {"id":"..."} before approving.
- dispatch_task with {"id":"..."} queues one draft. Check list_tasks, get_agent_status and get_task_status. Status reflects configuration and job counts, not live availability or remaining credits.
- pause_dispatcher with {"mode":"on"} stops new claims, including after restart. Use off to resume. cancel_task with id closes locally. Stop already-started runs at the provider separately.
- One outstanding run per provider. A run expires after 30 minutes. Only explicit HTTP 429 responses retry automatically (up to three attempts). Check remote history before creating a replacement with a new key after any uncertain outcome.
- Test one synthetic job per provider, verify usage on the provider dashboard and confirm results before expanding access. No paid API fallback in this code. It cannot prevent provider-side credit use or enforce an account-wide spend cap.
