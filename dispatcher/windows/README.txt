NEXUS Windows Review Runner 0.5 | unsigned pilot
================================================
FIRST CHECK. Extract the ZIP to a new folder. Double-click Check-PC.cmd
as a normal user. Read the report, then press any key to exit.
The report does not install files, contact NEXUS, or start Codex.
You can also run node setup.mjs --check from this folder.
A CHECK means pause and review. Do not disable security controls.
No PowerShell scripts or execution policy changes are needed.

Needs Windows 10/11 x64 or ARM64, Node 24+, Git, Windows tar and the
built-in .NET Framework 4 compiler. No npm or administrator rights needed.
Setup checks for the compiler. The adapter is built only during installation.
No Windows runtime or live service validation has been performed yet.

LATER, AFTER REVIEW AND AUTHORIZATION
Use your existing Windows login. Open normally without administrator rights.
Setup checks for medium integrity even if you belong to Administrators.
The private CLI home and separate checkout keep project files organized.
They cannot isolate other files or credentials accessible to your user.
Only accept trusted review prompts. Keep automatic routes off during testing.
Use a clean, standalone Git clone at %LOCALAPPDATA%\NexusReviewWorkspace05.
Before option 5, check it for sensitive content. Common private files,
links, dirty or ignored files are blocked. This cannot detect every secret.
Removal leaves the separate checkout untouched.
Do not use your personal checkout, secrets or project MCP overrides.
If an older pilot is installed, stop it and retire it before installing.
No existing pilot settings are migrated or deleted automatically.

Open Setup.cmd and select one action at a time.
2  Install under %LOCALAPPDATA%\NexusReviewPilot05. Compile Account.cs
   locally to access Windows per-user protection. Test it with dummy data.
3  Fetch only the pinned native Windows @openai/codex 0.179.0 package.
   Check the npm registry signature and SHA-512 before extraction. A key
   rotation or mismatch stops installation. Check the stored executable
   hash at launch. Local hashes do not protect against a compromised user.
4  Sign in with ChatGPT. Check allowance and paid credits separately.
5  After dispatcher deployment, enter the dedicated checkout and the
   DISPATCH_CODEX token only. Never use an owner key. Only tools/list
   is called. Settings are protected by Windows DPAPI for this user.
6  Start in the foreground. Reviews consume allowance. Ctrl+C stops polling.
7  Enable at next sign-in. Starts in a visible console. No immediate run.
8  Disable future starts. Stop any active console separately with Ctrl+C.
9  Remove the pilot including its private CLI and local settings. Sign out
   and revoke credentials separately. No changes to your Git checkout.

Only https://nexusbrain.apps.grok.bot/api/dispatch/mcp is used by setup.
The runner polls every minute while idle. After 3 minutes without a check-in,
the dispatcher can return a manual ChatGPT prompt for new work. No automatic
replay or phone alert. Check unfinished jobs before retrying. Reviews only.
