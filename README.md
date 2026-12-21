# NEXUS

A small multi-model workspace. Connect OpenRouter with OAuth PKCE, or paste your own keys for xAI, OpenAI, Anthropic, and Gemini. Chat streams over server-sent events, including a three-round collaborate pass: draft, critique, final synthesis.

## Run

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

Copy `.env.example` to `.env.local` for the session secret:

| Variable | Role |
| --- | --- |
| `SESSION_SECRET` | Required in production. Seals session cookies with AES-256-GCM. |

Each visitor connects their own OpenRouter account or pastes their own provider keys. Those keys stay in that visitor's `HttpOnly`, `SameSite=Lax` session cookie. The hosted app never reads server-owner provider keys, and the browser never receives a saved key back.

OpenRouter uses PKCE (`S256`) against `https://openrouter.ai/auth`. The server exchanges the code at `https://openrouter.ai/api/v1/auth/keys`. The callback has to be `localhost` or `https`.

## Check

```bash
npm test
npm run build
```
