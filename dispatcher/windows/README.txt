NEXUS Windows Review Runner | unsigned pilot 0.3
Windows 10/11, Windows PowerShell 5.1, Node.js 24 LTS and Git.

Extract all files. Review the scripts, then open Setup.cmd and choose 1.
If Windows policy blocks unsigned PowerShell scripts, stop. Use an approved
signed copy or ask your administrator. Do not weaken machine policy.
No administrator privileges or inbound network ports are required by this installer.

Do not run until reviewed. Use a separate standard Windows account.
Before deployment use options 1 and 2 only. 2 copies files to
%LOCALAPPDATA%\NexusReviewPilot. It does not start the worker. Stop an
existing worker with 8 before updating. Use a dedicated Windows user.

When authorized:
3 installs a pinned native Codex package via npm into the pilot folder.
Skip if option 1 already shows a suitable native codex.exe.
4 opens Codex login. Choose ChatGPT. Verify plan limits and paid credit
settings independently. The runner rejects API key environment variables.
5 requires the deployed /api/dispatch/mcp endpoint on nexusbrain.apps.grok.bot, DISPATCH_CODEX
worker token (never the owner key), and a dedicated trusted local Git
checkout with no secrets or project MCP overrides. It checks tools/list
without claiming work. Windows protects the token via per-user DPAPI.
Never share settings.xml. The ordinary /mcp memory URL cannot be used. Reconfigure v0.1 settings.
6 starts polling now. Approved jobs can consume ChatGPT allowance.
7 adds a Startup shortcut for this user and starts polling immediately.
8 disables startup and stops polling. Check any in-flight job separately.
9 removes the pilot folder including the private CLI and settings after
confirmation. Sign out separately if needed. Revoke the worker token
on the dispatcher. The shared Codex login and Git checkout remain.

The hosted route must be online before option 5. An idle runner checks in
every 60 seconds. After 180 seconds of silence, new reviews switch to manual
ChatGPT prompts. No replay on reconnect. No independent phone push.
The worker currently performs read-only reviews, not code edits.
No live provider tests or Windows runtime validation in this build.
