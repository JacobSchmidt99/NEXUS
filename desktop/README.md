# NEXUS desktop

Zero-Docker, zero-Python installer for Windows and macOS. A Tauri 2 window titled **NEXUS** starts the bundled `nexus-server` sidecar, waits for `GET /api/health`, then loads `http://127.0.0.1:3000`. User data (SQLite database, master key, config) lives in the OS app-data folder:

- Windows: `%APPDATA%\NEXUS`
- macOS: `~/Library/Application Support/NEXUS`

The sidecar binds `127.0.0.1:3000` so Sign in with ChatGPT can use `http://127.0.0.1:3000/api/auth/chatgpt/callback`. Sign-in and provider links for `auth.openai.com`, `chatgpt.com`, `claude.ai`, and `grok.com` open in the system browser. Quitting the window stops the sidecar.

## Local build

Install Rust, Node.js 22, Python 3.12, and the platform compiler (Visual Studio C++ tools on Windows, Xcode CLT on macOS). From the repository root:

```bash
python desktop/build-sidecar.py
cd desktop
npm install
npm run build
```

`build-sidecar.py` writes `desktop/src-tauri/binaries/nexus-server-<target-triple>` (`.exe` on Windows). Tauri then produces:

- Windows: `.exe` (NSIS) and `.msi`
- macOS: `.dmg`

Unsigned builds may trigger SmartScreen or Gatekeeper. WebView2 Runtime is required on Windows.

To run the sidecar without Tauri:

```bash
PYTHONPATH=core python desktop/sidecar/nexus_server.py --port 3000
```

## Release

```bash
git tag v0.1.0 && git push --tags
```

The `release-desktop` workflow also accepts **Run workflow**. Tag builds attach the Windows and macOS installers to the GitHub Release.
