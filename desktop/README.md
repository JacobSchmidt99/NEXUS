# NEXUS desktop preview v0.2.1

A Tauri 2 native Windows window for the validated v0.2 workspace. It is **not yet a Docker-free application**: it connects to the existing dashboard on 127.0.0.1:3000. When the port is unavailable, a bundled recovery screen explains how to start the engine. No external provider requests are automated, no API keys are added, and the desktop shell exposes no native IPC capabilities to the dashboard. Only the existing exact ChatGPT, Claude and Grok URLs may open in the default browser.

## Build and test

The Windows desktop preview workflow attempts to build an unsigned installer and executable from the desktop branch. Download the artifact from the successful Actions run, extract it and run the executable or installer. SmartScreen may identify the unsigned preview; do not disable SmartScreen. Verify the artifact is from this private repo. WebView2 Runtime must be available.

For local builds on Windows with Rust, the supported Visual Studio C++ build tools and Node.js installed:
```powershell
cd desktop
npm install
npm run build
```

Test startup with backend running and stopped; app navigation, Cosmic Hub animation, existing projects, manual handoffs and provider links opening in the default browser. Verify window close does not stop Docker or delete data. Measure RAM and startup time. This is a development shell only: local endpoint identity, installer signing, dependency lockfiles and the Docker-free SQLite/sidecar architecture are still open.
