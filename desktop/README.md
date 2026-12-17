# NEXUS desktop preview v0.2.1

A Tauri 2 native Windows window for the local dashboard at 127.0.0.1:3000. When the port is unavailable, a bundled recovery screen explains how to start the engine. The shell exposes no native IPC capabilities to the dashboard. Sign-in and provider links open in the system browser only for https://auth.openai.com, https://chatgpt.com, https://claude.ai, and https://grok.com. API keys and OAuth tokens stay in the core service, not in the webview.

## Build and test

The Windows desktop preview workflow attempts to build an unsigned installer and executable from the desktop branch. Download the artifact from the successful Actions run, extract it and run the executable or installer. SmartScreen may identify the unsigned preview; do not disable SmartScreen. Verify the artifact is from this repository. WebView2 Runtime must be available.

For local builds on Windows with Rust, the supported Visual Studio C++ build tools and Node.js installed:
```powershell
cd desktop
npm install
npm run build
```

Test startup with backend running and stopped; app navigation, Cosmic Hub animation, existing projects, manual handoffs and provider links opening in the default browser. Verify window close does not stop Docker or delete data. Measure RAM and startup time. This is a development shell only: local endpoint identity, installer signing, dependency lockfiles and the Docker-free SQLite/sidecar architecture are still open.
