import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import { createEmitter, iterateSse } from "./sse";
import { createPkce, exchangeOpenRouterCode, openRouterAuthorizeUrl } from "./pkce";
import {
  addPending,
  blankSession,
  cookieValue,
  flushPending,
  open,
  resetPending,
  seal,
  toPublic,
} from "./session";
import { executeChat, readModelStream, redact, resolveLanes, streamCompletion, type Lane } from "./llm";
import { handleChat, handleOpenRouterCallback, handleOpenRouterStart, handleSession } from "./routes";
import { decideProposal as decideLegacyProposal } from "./brain";
import { handleAuth, handleBrain } from "./cloud-routes";
import { handleMcp } from "./mcp";
import { previewMemory, updateNote, completeHandoff, decideProposal, getMemory, promotePending, saveMemory } from "./memory";
import { hasTag, shouldDispatchHandoff } from "./grok-handoff";
import { authorizationServerMetadata, consent, denyConsent, protectedResourceMetadata, registerClient, tokenEndpoint } from "./oauth";
import { resetTokenFromLocation } from "./reset-token";
import { POST as chatGone } from "../app/api/chat/route";
import { GET as sessionGone } from "../app/api/session/route";
import { GET as openRouterGone } from "../app/api/openrouter/start/route";
import { resetLimits } from "./limit";
import { requireSessionSecret } from "./session";
import { sql } from "./db";
import { applySse, historyForProvider, type Exchange } from "./transcript";
import type { ProviderId } from "./types";

const SECRET = "test-secret-not-used-in-prod";
process.env.SESSION_SECRET = SECRET;

function setNodeEnv(value: "test" | "production") {
  Reflect.set(process.env, "NODE_ENV", value);
}

setNodeEnv("test");
const OPENAI_KEY = "sk-openai-NEXUS-TEST-KEY";
const XAI_KEY = "sk-xai-NEXUS-TEST-KEY";
const ANTHROPIC_KEY = "sk-ant-NEXUS-TEST-KEY";
const OR_KEY = "sk-or-NEXUS-TEST-KEY";
const originalFetch = globalThis.fetch;

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "Content-Type": "text/event-stream" } });
}

function openaiChunks(text: string, input = 11, output = 4): string[] {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: input, completion_tokens: output } })}\n\n`,
    "data: [DONE]\n\n",
  ];
}

function anthropicChunks(text: string): string[] {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 9 } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } })}\n\n`,
  ];
}

function chatRequest(body: unknown, extra?: { cookie?: string; signal?: AbortSignal }): Request {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (extra?.cookie) headers.set("cookie", extra.cookie);
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: extra?.signal,
  });
}

function keyedCookie(keys: Partial<Record<ProviderId, string>>): string {
  const session = blankSession();
  session.keys = keys;
  return `nexus_session=${encodeURIComponent(seal(session))}`;
}

describe("nexus", { concurrency: 1 }, () => {
  afterEach(async () => {
    process.env.SESSION_SECRET = SECRET;
    setNodeEnv("test");
    delete process.env.XAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.APP_ORIGIN;
    delete process.env.GROK_HANDOFF_OWNER_ID;
    delete process.env.GROK_HANDOFF_WEBHOOK_URL;
    delete process.env.GROK_HANDOFF_WEBHOOK_SECRET;
    resetPending();
    await resetLimits();
    globalThis.fetch = originalFetch;
  });

  test("PKCE S256 challenge is the base64url SHA-256 of the verifier and stays out of the URL", () => {
    const pkce = createPkce();
    const expected = createHash("sha256").update(pkce.verifier).digest("base64url");
    assert.equal(pkce.challenge, expected);
    assert.equal(pkce.challenge.includes("="), false);
    const url = openRouterAuthorizeUrl({
      callbackUrl: "http://localhost:3000/api/openrouter/callback",
      challenge: pkce.challenge,
      state: pkce.state,
    });
    assert.equal(url.origin + url.pathname, "https://openrouter.ai/auth");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("code_challenge"), pkce.challenge);
    assert.equal(url.searchParams.get("callback_url"), "http://localhost:3000/api/openrouter/callback");
    assert.equal(url.searchParams.get("state"), pkce.state);
    assert.equal(url.toString().includes(pkce.verifier), false);
  });

  test("code exchange posts the verifier to OpenRouter and returns only the key", async () => {
    let seen: { url: string; body: string; headers: Record<string, string> } | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      seen = {
        url: String(input),
        body: String(init?.body),
        headers: init?.headers as Record<string, string>,
      };
      return new Response(JSON.stringify({ key: OR_KEY, user_id: "user_1" }), { status: 200 });
    };
    const key = await exchangeOpenRouterCode("auth-code", "verifier-value", fetchImpl);
    assert.equal(key, OR_KEY);
    assert.equal(seen!.url, "https://openrouter.ai/api/v1/auth/keys");
    assert.deepEqual(JSON.parse(seen!.body), {
      code: "auth-code",
      code_verifier: "verifier-value",
      code_challenge_method: "S256",
    });
    assert.equal(JSON.stringify(seen!.headers).toLowerCase().includes("bearer"), false);
  });

  test("session seal round-trips and rejects tampering", () => {
    const session = blankSession();
    session.keys.openai = OPENAI_KEY;
    const token = seal(session);
    assert.equal(token.includes(OPENAI_KEY), false);
    const opened = open(token) as { keys: { openai: string } };
    assert.equal(opened.keys.openai, OPENAI_KEY);
    const broken = `${token.slice(0, -4)}AAAA`;
    assert.equal(open(broken), null);
  });

  test("production refuses to seal without SESSION_SECRET", () => {
    delete process.env.SESSION_SECRET;
    setNodeEnv("production");
    assert.throws(() => seal({ ok: true }), /SESSION_SECRET/);
    assert.throws(() => requireSessionSecret(), /SESSION_SECRET/);
  });

  test("non-production sealing does not use a hardcoded fallback secret", () => {
    delete process.env.SESSION_SECRET;
    setNodeEnv("test");
    const token = seal({ ok: true });
    process.env.SESSION_SECRET = "nexus-dev-only-secret";
    assert.equal(open(token), null);
  });

  test("public session hides keys and unconnected zero rows", () => {
    const session = blankSession();
    session.keys.openrouter = OR_KEY;
    session.usage.openai = { input: 3, output: 4 };
    session.usage.xai = { input: 0, output: 0 };
    const pub = toPublic(session);
    const encoded = JSON.stringify(pub);
    assert.equal(encoded.includes(OR_KEY), false);
    assert.equal(pub.connectedCount, 1);
    assert.deepEqual(
      pub.usage.map((row) => row.id),
      ["openrouter", "openai"],
    );
    assert.equal(pub.usage.find((row) => row.id === "openrouter")?.input, 0);
    assert.equal(pub.usage.find((row) => row.id === "openai")?.output, 4);
    assert.equal(pub.usage.some((row) => row.id === "xai"), false);
    assert.equal(pub.usage.some((row) => row.id === "anthropic"), false);
  });

  test("a visitor session key is saved, hidden, and removed without using server env keys", async () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const saved = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "sk-session-override-key" }),
      }),
    );
    const savedBody = await saved.json();
    assert.equal(savedBody.providers.find((item: { id: string }) => item.id === "openai").source, "session");
    assert.equal(JSON.stringify(savedBody).includes("sk-session-override-key"), false);
    const cookie = saved.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, /Secure/i);
    const stored = open(cookieValue(cookie)) as { keys: { openai: string } };
    assert.equal(stored.keys.openai, "sk-session-override-key");

    const removed = await handleSession(
      new Request("http://localhost/api/session?provider=openai", {
        method: "DELETE",
        headers: { cookie: cookie.split(";")[0] },
      }),
    );
    const removedBody = await removed.json();
    const openai = removedBody.providers.find((item: { id: string }) => item.id === "openai");
    assert.equal(openai.source, null);
    assert.equal(openai.connected, false);
    assert.equal(openai.env, false);
    assert.equal(removedBody.connectedCount, 0);
  });

  test("https and forwarded proto mark the cookie Secure", async () => {
    const https = await handleSession(new Request("https://nexus.example/api/session"));
    assert.match(https.headers.get("set-cookie") ?? "", /Secure/i);
    const forwarded = await handleSession(
      new Request("http://internal/api/session", { headers: { "x-forwarded-proto": "https" } }),
    );
    assert.match(forwarded.headers.get("set-cookie") ?? "", /Secure/i);
    setNodeEnv("production");
    const production = await handleSession(new Request("http://localhost/api/session"));
    assert.match(production.headers.get("set-cookie") ?? "", /Secure/i);
  });

  test("a pasted key is detected, verified, and saved without echoing the secret", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input, init) => {
      seen.push(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer sk-or-v1-session-key");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const saved = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "sk-or-v1-session-key" }),
      }),
    );
    const body = await saved.json();
    assert.equal(saved.status, 200);
    assert.equal(seen[0], "https://openrouter.ai/api/v1/key");
    assert.equal(body.providers.find((item: { id: string }) => item.id === "openrouter").source, "session");
    assert.equal(JSON.stringify(body).includes("sk-or-v1-session-key"), false);
  });

  test("a rejected key is not saved and an AIza key connects Gemini", async () => {
    globalThis.fetch = (async () => new Response("no", { status: 401 })) as typeof fetch;
    const rejected = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "xai-rejected-session-key" }),
      }),
    );
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get("set-cookie"), null);

    const seen: string[] = [];
    globalThis.fetch = (async (input, init) => {
      seen.push(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer AIzaSyNEXUS-TEST-KEY");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const google = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "AIzaSyNEXUS-TEST-KEY" }),
      }),
    );
    const googleBody = await google.json();
    assert.equal(google.status, 200);
    assert.equal(seen[0], "https://generativelanguage.googleapis.com/v1beta/openai/models");
    assert.equal(googleBody.providers.find((item: { id: string }) => item.id === "gemini").source, "session");
    assert.equal(JSON.stringify(googleBody).includes("AIzaSyNEXUS-TEST-KEY"), false);
  });

  test("usage flushes from memory into the next session read", async () => {
    const session = blankSession();
    session.keys.openai = OPENAI_KEY;
    addPending(session.id, "openai", 2, 5);
    const cookie = `nexus_session=${encodeURIComponent(seal(session))}`;
    const first = await handleSession(new Request("http://localhost/api/session", { headers: { cookie } }));
    const body = await first.json();
    assert.equal(body.usage.find((row: { id: string }) => row.id === "openai").input, 2);
    assert.equal(body.usage.find((row: { id: string }) => row.id === "openai").output, 5);
    const nextCookie = first.headers.get("set-cookie")?.split(";")[0] ?? "";
    const second = await handleSession(new Request("http://localhost/api/session", { headers: { cookie: nextCookie } }));
    const again = await second.json();
    assert.equal(again.usage.find((row: { id: string }) => row.id === "openai").output, 5);
  });

  test("SSE frames survive a split chunk and ignore comments and thinking", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": nexus\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"He"));
        controller.enqueue(encoder.encode("llo\"}}]}\n\ndata: [DONE]\n\n"));
        controller.close();
      },
    });
    const parts: string[] = [];
    const result = await readModelStream("openai", stream, (text) => {
      parts.push(text);
      return undefined;
    });
    assert.deepEqual(parts, ["Hello"]);
    assert.equal(result.text, "Hello");

    const anthropic = sseResponse(anthropicChunks("Answer")).body!;
    const hidden: string[] = [];
    const anthropicResult = await readModelStream("anthropic", anthropic, (text) => {
      hidden.push(text);
    });
    assert.deepEqual(hidden, ["Answer"]);
    assert.equal(anthropicResult.input, 9);
    assert.equal(anthropicResult.output, 3);
  });

  test("emitter writes whole frames in order", async () => {
    const writes: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const emit = createEmitter(async (bytes) => {
      started += 1;
      if (started === 1) await gate;
      writes.push(new TextDecoder().decode(bytes));
    });
    const first = emit("delta", { text: "A" });
    const second = emit("delta", { text: "B" });
    release();
    await Promise.all([first, second]);
    assert.deepEqual(writes, ['event: delta\ndata: {"text":"A"}\n\n', 'event: delta\ndata: {"text":"B"}\n\n']);
  });

  test("provider errors redact secrets", async () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: `bad ${OPENAI_KEY} sk-nexus*************-key` } }),
        { status: 401 },
      )) as typeof fetch;
    const session = blankSession();
    session.keys.openai = OPENAI_KEY;
    const lanes = resolveLanes(session, { type: "one", provider: "openai", model: "gpt-6.3-astra" });
    assert.ok("lanes" in lanes);
    await assert.rejects(
      () =>
        streamCompletion({
          lane: lanes.lanes[0],
          phase: "chat",
          system: "Be brief.",
          messages: [{ role: "user", content: "Hi" }],
          signal: new AbortController().signal,
          onDelta: () => undefined,
        }),
      (error: Error) => {
        assert.match(error.message, /401/);
        assert.equal(error.message.includes(OPENAI_KEY), false);
        assert.equal(error.message.includes("sk-"), false);
        assert.equal(redact("sk-nexus*************-key", []).includes("sk-"), false);
        return true;
      },
    );
  });

  test("collaborate is three rounds and stops when aborted", async () => {
    const lanes: Lane[] = [
      { provider: "openai", model: "gpt-6.3-astra", apiKey: OPENAI_KEY },
      { provider: "xai", model: "grok-4.7", apiKey: XAI_KEY },
    ];
    const phases: string[] = [];
    await executeChat({
      lanes,
      histories: {},
      prompt: "Explain tides",
      collaborate: true,
      signal: new AbortController().signal,
      emit: async (event, data) => {
        if (event === "phase") phases.push(String(data.phase));
      },
      onUsage: () => undefined,
      complete: async ({ phase, messages }) => {
        phases.push(`call:${phase}`);
        const user = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
        if (phase === "critique") assert.match(user, /ALPHA/);
        if (phase === "final") {
          assert.match(user, /ALPHA/);
          assert.match(user, /BETA/);
        }
        return { text: phase === "draft" ? "ALPHA" : phase === "critique" ? "BETA" : "FINAL", input: 2, output: 2 };
      },
    });
    assert.deepEqual(
      phases.filter((item) => item === "draft" || item === "critique" || item === "final"),
      ["draft", "critique", "final"],
    );
    assert.equal(phases.filter((item) => item === "call:draft").length, 2);
    assert.equal(phases.filter((item) => item === "call:critique").length, 2);
    assert.equal(phases.filter((item) => item === "call:final").length, 1);

    const controller = new AbortController();
    const calls: string[] = [];
    await executeChat({
      lanes,
      histories: {},
      prompt: "Stop me",
      collaborate: true,
      signal: controller.signal,
      emit: async () => undefined,
      onUsage: () => undefined,
      complete: async ({ phase }) => {
        calls.push(phase);
        controller.abort();
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    });
    assert.equal(calls.every((phase) => phase === "draft"), true);
    assert.equal(calls.includes("critique"), false);
    assert.equal(calls.includes("final"), false);
  });

  test("all connected streams in parallel and the key never leaves the server", { timeout: 4000 }, async () => {
    const cookie = keyedCookie({ openai: OPENAI_KEY, xai: XAI_KEY });
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const urls: string[] = [];
    const auths: string[] = [];
    globalThis.fetch = (async (input, init) => {
      urls.push(String(input));
      const headers = init?.headers as Record<string, string>;
      auths.push(headers.Authorization ?? headers.authorization ?? "");
      started += 1;
      if (started === 2) release();
      await gate;
      return sseResponse(openaiChunks("Hello"));
    }) as typeof fetch;

    const response = await handleChat(
      chatRequest(
        {
          prompt: "Hello there",
          target: { type: "all" },
        },
        { cookie },
      ),
    );
    const text = await response.text();
    assert.equal(started, 2);
    assert.ok(urls.some((url) => url.includes("api.openai.com")));
    assert.ok(urls.some((url) => url.includes("api.x.ai")));
    assert.ok(auths.includes(`Bearer ${OPENAI_KEY}`));
    assert.ok(auths.includes(`Bearer ${XAI_KEY}`));
    assert.match(text, /event: delta/);
    assert.match(text, /Hello/);
    assert.equal(text.includes(OPENAI_KEY), false);
    assert.equal(text.includes(XAI_KEY), false);

    const follow = await handleSession(new Request("http://localhost/api/session", { headers: { cookie } }));
    const body = await follow.json();
    const usage = body.usage.find((row: { id: string }) => row.id === "openai");
    assert.equal(usage.input, 11);
    assert.equal(usage.output, 4);
    assert.equal(JSON.stringify(body).includes(OPENAI_KEY), false);
  });

  test("gemini streams through the OpenAI-compatible endpoint", async () => {
    const cookie = keyedCookie({ gemini: "AIzaSyNEXUS-TEST-KEY" });
    let url = "";
    let auth = "";
    let body = "";
    globalThis.fetch = (async (input, init) => {
      url = String(input);
      const headers = init?.headers as Record<string, string>;
      auth = headers.Authorization;
      body = String(init?.body);
      return sseResponse(openaiChunks("Flash"));
    }) as typeof fetch;
    const response = await handleChat(
      chatRequest(
        {
          prompt: "Hi",
          target: { type: "one", provider: "gemini", model: "gemini-2.5-flash" },
        },
        { cookie },
      ),
    );
    const text = await response.text();
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(auth, "Bearer AIzaSyNEXUS-TEST-KEY");
    assert.equal((JSON.parse(body) as { model: string }).model, "gemini-2.5-flash");
    assert.match(text, /Flash/);
    assert.equal(text.includes("AIzaSyNEXUS-TEST-KEY"), false);
  });

  test("anthropic streams text and keeps the key in the header", async () => {
    const cookie = keyedCookie({ anthropic: ANTHROPIC_KEY });
    let header = "";
    let body = "";
    globalThis.fetch = (async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      header = headers["x-api-key"];
      body = String(init?.body);
      return sseResponse(anthropicChunks("Noted"));
    }) as typeof fetch;
    const response = await handleChat(
      chatRequest(
        {
          prompt: "Status",
          history: { anthropic: [{ role: "user", content: "Earlier" }, { role: "assistant", content: "Ready" }] },
          target: { type: "one", provider: "anthropic", model: "claude-fable-5-2" },
        },
        { cookie },
      ),
    );
    const text = await response.text();
    assert.equal(header, ANTHROPIC_KEY);
    const parsed = JSON.parse(body) as { system: string; messages: { role: string }[] };
    assert.match(parsed.system, /NEXUS/);
    assert.equal(parsed.messages.some((message) => message.role === "system"), false);
    assert.match(text, /Noted/);
    assert.equal(text.includes("hidden"), false);
    assert.equal(text.includes(ANTHROPIC_KEY), false);
  });

  test("collaborate route stays inside three calls", async () => {
    const cookie = keyedCookie({ openai: OPENAI_KEY });
    const bodies: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(String(init?.body));
      const text = bodies.length === 1 ? "ALPHA" : bodies.length === 2 ? "BETA" : "FINAL";
      return sseResponse(openaiChunks(text, 1, 1));
    }) as typeof fetch;
    const response = await handleChat(
      chatRequest(
        {
          prompt: "Plan a trip",
          collaborate: true,
          target: { type: "one", provider: "openai", model: "gpt-6.3-astra" },
        },
        { cookie },
      ),
    );
    const text = await response.text();
    assert.equal(bodies.length, 3);
    assert.match(bodies[1], /ALPHA/);
    assert.match(bodies[2], /ALPHA/);
    assert.match(bodies[2], /BETA/);
    assert.match(text, /event: phase/);
    assert.match(text, /"phase":"final"/);
    assert.equal(text.includes(OPENAI_KEY), false);
  });

  test("abort ends the stream", { timeout: 4000 }, async () => {
    const cookie = keyedCookie({ openai: OPENAI_KEY });
    const controller = new AbortController();
    let fetches = 0;
    let started!: () => void;
    const seen = new Promise<void>((resolve) => {
      started = resolve;
    });
    globalThis.fetch = ((_input, init) => {
      fetches += 1;
      started();
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
          return;
        }
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }) as typeof fetch;

    const response = await handleChat(
      chatRequest(
        { prompt: "Wait", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } },
        { cookie, signal: controller.signal },
      ),
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const collected = (async () => {
      let text = "";
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        text += decoder.decode(next.value);
      }
      return text;
    })();
    await seen;
    controller.abort();
    const text = await collected;
    assert.equal(fetches, 1);
    assert.match(text, /event: (stopped|end)/);
    assert.equal(text.includes(OPENAI_KEY), false);
  });

  test("unknown models and disconnected providers are refused before any fetch", async () => {
    let called = false;
    globalThis.fetch = (() => {
      called = true;
      return Promise.reject(new Error("should not fetch"));
    }) as typeof fetch;
    const missing = await handleChat(
      chatRequest({ prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } }),
    );
    assert.equal(missing.status, 400);
    const unknown = await handleChat(
      chatRequest(
        { prompt: "Hi", target: { type: "one", provider: "openai", model: "not-a-model" } },
        { cookie: keyedCookie({ openai: OPENAI_KEY }) },
      ),
    );
    assert.equal(unknown.status, 400);
    assert.equal(called, false);
  });

  test("OpenRouter start redirects with PKCE and the callback stores the key", async () => {
    const start = await handleOpenRouterStart(new Request("https://nexus.example/api/openrouter/start"));
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location") ?? "");
    assert.equal(`${location.origin}${location.pathname}`, "https://openrouter.ai/auth");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.equal(location.searchParams.get("callback_url"), "https://nexus.example/api/openrouter/callback");
    const pkceHeader = start.headers.get("set-cookie") ?? "";
    assert.match(pkceHeader, /HttpOnly/i);
    assert.match(pkceHeader, /SameSite=Lax/i);
    assert.match(pkceHeader, /Secure/i);
    const bag = open(cookieValue(pkceHeader)) as { verifier: string; state: string };
    assert.equal(location.searchParams.get("state"), bag.state);
    assert.equal(location.searchParams.get("code_challenge"), createHash("sha256").update(bag.verifier).digest("base64url"));
    assert.equal(location.toString().includes(bag.verifier), false);

    globalThis.fetch = (async () => new Response(JSON.stringify({ key: OR_KEY }), { status: 200 })) as typeof fetch;
    const mismatch = await handleOpenRouterCallback(
      new Request(`https://nexus.example/api/openrouter/callback?code=auth-code&state=wrong`, {
        headers: { cookie: pkceHeader.split(";")[0] },
      }),
    );
    assert.equal(new URL(mismatch.headers.get("location") ?? "").searchParams.get("notice"), "openrouter_state");

    const callback = await handleOpenRouterCallback(
      new Request(`https://nexus.example/api/openrouter/callback?code=auth-code&state=${encodeURIComponent(bag.state)}`, {
        headers: { cookie: pkceHeader.split(";")[0] },
      }),
    );
    assert.equal(callback.status, 302);
    const back = new URL(callback.headers.get("location") ?? "");
    assert.equal(back.searchParams.get("notice"), "openrouter");
    assert.equal(back.toString().includes(OR_KEY), false);
    const sessionHeader = callback.headers.getSetCookie().find((cookie) => cookie.startsWith("nexus_session"));
    assert.ok(sessionHeader);
    assert.match(sessionHeader!, /HttpOnly/i);
    assert.match(sessionHeader!, /SameSite=Lax/i);
    const stored = open(cookieValue(sessionHeader!)) as { keys: { openrouter: string } };
    assert.equal(stored.keys.openrouter, OR_KEY);

    const expired = seal({ verifier: "v".repeat(32), state: "expired-state", exp: Date.now() - 1000 });
    const stale = await handleOpenRouterCallback(
      new Request("https://nexus.example/api/openrouter/callback?code=auth-code&state=expired-state", {
        headers: { cookie: `nexus_pkce=${encodeURIComponent(expired)}` },
      }),
    );
    assert.equal(new URL(stale.headers.get("location") ?? "").searchParams.get("notice"), "openrouter_state");
  });

  test("timed out streams do not hang", async () => {
    globalThis.fetch = ((_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as typeof fetch;
    const lane: Lane = { provider: "xai", model: "grok-4.7", apiKey: XAI_KEY };
    await assert.rejects(
      () =>
        streamCompletion({
          lane,
          phase: "chat",
          system: "Be brief.",
          messages: [{ role: "user", content: "Hi" }],
          signal: new AbortController().signal,
          onDelta: () => undefined,
          timeoutMs: 20,
        }),
      /Timed out/,
    );
  });

  test("transcript reducer assembles lanes and history uses the synthesis", () => {
    let exchange: Exchange = { id: "1", prompt: "Question", collaborate: true, cards: [] };
    exchange = applySse(exchange, "phase", {
      phase: "draft",
      lanes: [
        { provider: "openai", model: "gpt-6.3-astra", label: "OpenAI · GPT" },
        { provider: "xai", model: "grok-4.7", label: "xAI · Grok" },
      ],
    });
    exchange = applySse(exchange, "delta", { provider: "openai", phase: "draft", text: "One" });
    exchange = applySse(exchange, "delta", { provider: "openai", phase: "draft", text: " two" });
    exchange = applySse(exchange, "done", { provider: "openai", phase: "draft", input: 1, output: 2 });
    exchange = applySse(exchange, "stopped", {});
    const openai = exchange.cards.find((card) => card.provider === "openai");
    const xai = exchange.cards.find((card) => card.provider === "xai");
    assert.equal(openai?.text, "One two");
    assert.equal(openai?.state, "done");
    assert.equal(xai?.state, "stopped");

    const done: Exchange = {
      id: "2",
      prompt: "Question",
      collaborate: true,
      cards: [{ id: "final:openai", provider: "openai", model: "m", label: "OpenAI", phase: "final", text: "Synthesis", state: "done" }],
    };
    const history = historyForProvider([done], "xai" as ProviderId);
    assert.equal(history[1]?.content, "Synthesis");
    const single = historyForProvider(
      [
        {
          id: "3",
          prompt: "Only you",
          collaborate: false,
          cards: [{ id: "chat:openai", provider: "openai", model: "m", label: "OpenAI", phase: "chat", text: "Mine", state: "done" }],
        },
      ],
      "xai",
    );
    assert.equal(single.length, 0);
  });

  test("a missing production secret fails closed", async () => {
    delete process.env.SESSION_SECRET;
    setNodeEnv("production");
    const response = await handleSession(new Request("http://localhost/api/session"));
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.match(body.error, /SESSION_SECRET/);
  });

  test("flush is a no-op the second time", () => {
    const session = blankSession();
    addPending(session.id, "openai", 1, 1);
    assert.equal(flushPending(session), true);
    assert.equal(flushPending(session), false);
    assert.equal(session.usage.openai?.input, 1);
  });

  test("server env provider keys are never used for session or chat", async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyNEXUS-TEST-KEY";
    let called = false;
    globalThis.fetch = (() => {
      called = true;
      return Promise.reject(new Error("should not fetch"));
    }) as typeof fetch;

    const session = await handleSession(new Request("http://localhost/api/session"));
    const body = await session.json();
    assert.equal(body.connectedCount, 0);
    assert.equal(
      body.providers.every((provider: { connected: boolean; source: string | null; env: boolean }) => {
        return provider.connected === false && provider.source === null && provider.env === false;
      }),
      true,
    );

    const chat = await handleChat(
      chatRequest({ prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } }),
    );
    assert.equal(chat.status, 400);
    assert.equal(called, false);
  });

  test("one visitor cannot read or spend another visitor's session keys", async () => {
    const alice = keyedCookie({ openai: OPENAI_KEY });
    const bob = keyedCookie({ xai: XAI_KEY });
    const aliceSession = await handleSession(new Request("http://localhost/api/session", { headers: { cookie: alice } }));
    const bobSession = await handleSession(new Request("http://localhost/api/session", { headers: { cookie: bob } }));
    const aliceBody = await aliceSession.json();
    const bobBody = await bobSession.json();
    assert.equal(aliceBody.providers.find((item: { id: string }) => item.id === "openai").connected, true);
    assert.equal(aliceBody.providers.find((item: { id: string }) => item.id === "xai").connected, false);
    assert.equal(bobBody.providers.find((item: { id: string }) => item.id === "xai").connected, true);
    assert.equal(bobBody.providers.find((item: { id: string }) => item.id === "openai").connected, false);
    assert.equal(JSON.stringify(aliceBody).includes(OPENAI_KEY), false);
    assert.equal(JSON.stringify(bobBody).includes(XAI_KEY), false);

    let used = "";
    globalThis.fetch = (async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      used = headers.Authorization ?? headers.authorization ?? "";
      return sseResponse(openaiChunks("Mine"));
    }) as typeof fetch;
    const stolen = await handleChat(
      chatRequest(
        { prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } },
        { cookie: bob },
      ),
    );
    assert.equal(stolen.status, 400);
    const own = await handleChat(
      chatRequest(
        { prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } },
        { cookie: alice },
      ),
    );
    await own.text();
    assert.equal(own.status, 200);
    assert.equal(used, `Bearer ${OPENAI_KEY}`);
  });

  test("chat, key saves, and OpenRouter start refuse a burst from the same caller", async () => {
    const cookie = keyedCookie({ openai: OPENAI_KEY });
    globalThis.fetch = (async () => sseResponse(openaiChunks("Hi"))) as typeof fetch;
    for (let index = 0; index < 20; index += 1) {
      const response = await handleChat(
        chatRequest(
          { prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } },
          { cookie },
        ),
      );
      assert.equal(response.status, 200);
      await response.text();
    }
    const blockedChat = await handleChat(
      chatRequest(
        { prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } },
        { cookie },
      ),
    );
    assert.equal(blockedChat.status, 429);

    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    for (let index = 0; index < 20; index += 1) {
      const saved = await handleSession(
        new Request("http://localhost/api/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: "sk-session-rate-limit-key" }),
        }),
      );
      assert.equal(saved.status, 200);
    }
    const blockedSave = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "sk-session-rate-limit-key" }),
      }),
    );
    assert.equal(blockedSave.status, 429);

    for (let index = 0; index < 15; index += 1) {
      const start = await handleOpenRouterStart(new Request("https://nexus.example/api/openrouter/start"));
      assert.equal(start.status, 302);
    }
    const blockedOauth = await handleOpenRouterStart(new Request("https://nexus.example/api/openrouter/start"));
    assert.equal(blockedOauth.status, 429);
  });

  test("oversized session and chat bodies are refused", async () => {
    const session = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json", "content-length": "9000" },
        body: JSON.stringify({ key: "sk-session-rate-limit-key" }),
      }),
    );
    assert.equal(session.status, 413);
    const chat = await handleChat(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", "content-length": "300000" },
        body: JSON.stringify({ prompt: "Hi", target: { type: "one", provider: "openai", model: "gpt-6.3-astra" } }),
      }),
    );
    assert.equal(chat.status, 413);
    const streamed = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: `sk-${"a".repeat(9000)}` }),
      }),
    );
    assert.equal(streamed.status, 413);
  });

  test("accounts sign up, sign in, and stay isolated from each other", async () => {
    const alice = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    assert.equal(alice.status, 200);
    const duplicate = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.headers.get("set-cookie"), null);
    assert.equal(((await duplicate.json()) as { message: string }).message, "If that email can be used for a new account, sign in to continue.");
    const aliceCookie = alice.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.match(alice.headers.get("set-cookie") ?? "", /HttpOnly/i);

    const bob = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "bob@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const bobCookie = bob.headers.get("set-cookie")?.split(";")[0] ?? "";

    const saved = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({ action: "save", content: "Alice private note", kind: "fact" }),
      }),
    );
    const note = (await saved.json()) as { id: string; status: string };
    assert.equal(note.status, "saved");
    const stolen = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: bobCookie },
        body: JSON.stringify({ action: "delete-note", id: note.id }),
      }),
    );
    assert.equal(stolen.status, 404);

    const aliceBrain = await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: aliceCookie } }));
    const bobBrain = await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: bobCookie } }));
    const aliceState = (await aliceBrain.json()) as { notes: { id: string; body: string }[] };
    const bobState = (await bobBrain.json()) as { notes: { id: string }[] };
    assert.equal(aliceState.notes.some((item) => item.id === note.id), true);
    assert.equal(bobState.notes.some((item) => item.id === note.id), false);
    assert.equal(aliceState.notes[0]?.body, "Alice private note");

    const gone = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({ action: "approve", id: note.id }),
      }),
    );
    assert.equal(gone.status, 410);

    await sql(
      "insert into memory_proposals (id, user_id, body, kind, project, tags, source, status) values ($1, $2, $3, 'fact', '', '', 'claude', 'pending')",
      ["pending-note", ((await alice.json()) as { user: { id: string } }).user.id, "Hidden pending fact"],
    );
    const promoted = (await (await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: aliceCookie } }))).json()) as {
      notes: { body: string }[];
    };
    assert.equal(promoted.notes.some((item) => item.body === "Hidden pending fact"), true);

    const aliceClients = (await (await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: aliceCookie } }))).json()) as {
      clients: { name: string }[];
    };
    const bobClients = (await (await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: bobCookie } }))).json()) as {
      clients: { name: string }[];
    };
    assert.equal(aliceClients.clients.length, 0);
    assert.equal(bobClients.clients.length, 0);
    const createdToken = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({ action: "mcp-create", name: "Claude" }),
      }),
    );
    const aliceBearer = ((await createdToken.json()) as { token: string }).token;
    await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${aliceBearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
    );
    const afterUse = (await (await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: aliceCookie } }))).json()) as {
      clients: { name: string; lastUsedAt: string | null }[];
    };
    const bobAfter = (await (await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie: bobCookie } }))).json()) as {
      clients: { name: string }[];
    };
    assert.equal(afterUse.clients.some((client) => client.name === "Claude" && Boolean(client.lastUsedAt)), true);
    assert.equal(bobAfter.clients.some((client) => client.name === "Claude"), false);
  });

  test("signed-in keys are encrypted at rest and never returned", async () => {
    const signup = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "keys@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const cookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const saved = await handleSession(
      new Request("http://localhost/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ key: OPENAI_KEY }),
      }),
    );
    const body = await saved.json();
    assert.equal(saved.status, 200);
    assert.equal(JSON.stringify(body).includes(OPENAI_KEY), false);
    assert.equal(body.providers.find((item: { id: string }) => item.id === "openai").connected, true);

    const rows = await sql<{ secret: string }>("select secret from connections");
    assert.equal(rows.some((row) => row.secret.includes(OPENAI_KEY)), false);
    assert.equal(rows.some((row) => row.secret.startsWith("v1.")), true);

    const again = await handleSession(new Request("http://localhost/api/session", { headers: { cookie } }));
    const againBody = await again.json();
    assert.equal(againBody.providers.find((item: { id: string }) => item.id === "openai").connected, true);
    assert.equal(JSON.stringify(againBody).includes(OPENAI_KEY), false);
  });

  test("MCP tokens search saved memory and stop after revoke", async () => {
    const signup = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mcp@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const cookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    const created = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ action: "mcp-create", name: "Claude" }),
      }),
    );
    const tokenBody = (await created.json()) as { id: string; token: string };
    assert.match(tokenBody.token, /^nxm_/);
    const stored = await sql<{ token_hash: string }>("select token_hash from mcp_tokens where id = $1", [tokenBody.id]);
    assert.equal(stored[0]?.token_hash.includes(tokenBody.token), false);

    const proposed = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${tokenBody.token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "save_memory", arguments: { content: "From Claude", kind: "fact", source: "claude" } },
        }),
      }),
    );
    assert.equal(proposed.status, 200);

    const listed = await handleBrain(new Request("http://localhost/api/brain", { headers: { cookie } }));
    const state = (await listed.json()) as { notes: { body: string }[] };
    assert.equal(state.notes.some((item) => item.body === "From Claude"), true);

    const memory = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${tokenBody.token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "search_memory", arguments: { query: "Claude" } },
        }),
      }),
    );
    const memoryBody = (await memory.json()) as { result: { content: { text: string }[] } };
    assert.match(memoryBody.result.content[0]?.text ?? "", /From Claude/);

    await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ action: "mcp-revoke", id: tokenBody.id }),
      }),
    );
    const revoked = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${tokenBody.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      }),
    );
    assert.equal(revoked.status, 401);
  });

  test("signup rejects a password confirmation mismatch", async () => {
    const response = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mismatch@example.com", password: "correct-horse", confirm: "different-horse" }),
      }),
      "signup",
    );
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, "Passwords do not match.");
  });

  test("a recovery code resets the password and invalidates the old session", async () => {
    const signup = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "recover@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const created = (await signup.json()) as { recoveryCode: string };
    assert.match(created.recoveryCode, /^nxr_/);
    const oldCookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    const stored = await sql<{ recovery_hash: string }>("select recovery_hash from users where email = $1", ["recover@example.com"]);
    assert.equal(stored[0]?.recovery_hash.includes(created.recoveryCode), false);

    const failed = await handleAuth(
      new Request("http://localhost/api/auth/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "recover@example.com",
          recoveryCode: "nxr_wrong-code-value",
          password: "new-correct-horse",
          confirm: "new-correct-horse",
        }),
      }),
      "reset",
    );
    assert.equal(failed.status, 400);
    assert.equal(((await failed.json()) as { error: string }).error, "Could not reset that password.");

    const reset = await handleAuth(
      new Request("http://localhost/api/auth/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "recover@example.com",
          recoveryCode: created.recoveryCode,
          password: "new-correct-horse",
          confirm: "new-correct-horse",
        }),
      }),
      "reset",
    );
    assert.equal(reset.status, 200);
    const next = (await reset.json()) as { recoveryCode: string };
    assert.match(next.recoveryCode, /^nxr_/);
    assert.notEqual(next.recoveryCode, created.recoveryCode);

    const stale = await handleAuth(new Request("http://localhost/api/auth/me", { headers: { cookie: oldCookie } }), "me");
    assert.equal(((await stale.json()) as { user: unknown }).user, null);

    const login = await handleAuth(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "recover@example.com", password: "new-correct-horse" }),
      }),
      "login",
    );
    assert.equal(login.status, 200);
  });

  test("email reset tokens are hashed, expire, work once, and invalidate sessions", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.APP_ORIGIN = "https://nexusbrain.apps.grok.bot";
    const signup = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mailreset@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const oldCookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    let mailed = "";
    globalThis.fetch = (async (input, init) => {
      mailed = String(init?.body ?? "");
      assert.equal(String(input), "https://api.resend.com/emails");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const missing = await handleAuth(
      new Request("http://localhost/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.com" }),
      }),
      "forgot-password",
    );
    const sent = await handleAuth(
      new Request("http://localhost/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mailreset@example.com" }),
      }),
      "forgot-password",
    );
    assert.equal(missing.status, 200);
    assert.equal(sent.status, 200);
    assert.deepEqual(await missing.json(), await sent.json());
    const payload = JSON.parse(mailed) as { from: string; to: string[]; text: string };
    assert.equal(payload.from, "NEXUS <onboarding@resend.dev>");
    assert.deepEqual(payload.to, ["mailreset@example.com"]);
    let token = new URLSearchParams(new URL(payload.text.split("\n")[0].replace("Reset your password: ", "")).hash.replace(/^#/, "")).get("reset_token");
    assert.ok(token);
    const stored = await sql<{ token_hash: string }>("select token_hash from password_reset_tokens");
    assert.equal(stored.some((row) => row.token_hash === token), false);

    const firstToken = token;
    globalThis.fetch = (async (_input, init) => {
      mailed = String(init?.body ?? "");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await handleAuth(
      new Request("http://localhost/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mailreset@example.com" }),
      }),
      "forgot-password",
    );
    const secondPayload = JSON.parse(mailed) as { text: string };
    const secondToken = new URLSearchParams(new URL(secondPayload.text.split("\n")[0].replace("Reset your password: ", "")).hash.replace(/^#/, "")).get("reset_token");
    const staleLink = await handleAuth(
      new Request("http://localhost/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: firstToken, password: "new-correct-horse", confirm: "new-correct-horse" }),
      }),
      "reset-password",
    );
    assert.equal(staleLink.status, 400);
    assert.ok(secondToken);
    token = secondToken;

    await sql("update password_reset_tokens set expires_at = now() - interval '1 minute' where used_at is null");
    const expired = await handleAuth(
      new Request("http://localhost/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password: "new-correct-horse", confirm: "new-correct-horse" }),
      }),
      "reset-password",
    );
    assert.equal(expired.status, 400);

    await sql("update password_reset_tokens set expires_at = now() + interval '30 minutes', used_at = null");
    const reset = await handleAuth(
      new Request("http://localhost/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password: "new-correct-horse", confirm: "new-correct-horse" }),
      }),
      "reset-password",
    );
    assert.equal(reset.status, 200);
    const reused = await handleAuth(
      new Request("http://localhost/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password: "another-horse", confirm: "another-horse" }),
      }),
      "reset-password",
    );
    assert.equal(reused.status, 400);
    const stale = await handleAuth(new Request("http://localhost/api/auth/me", { headers: { cookie: oldCookie } }), "me");
    assert.equal(((await stale.json()) as { user: unknown }).user, null);
    delete process.env.RESEND_API_KEY;
    delete process.env.APP_ORIGIN;
  });

  test("password reset email sends are capped per address", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.APP_ORIGIN = "https://nexusbrain.apps.grok.bot";
    await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "capreset@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    let sends = 0;
    globalThis.fetch = (async () => {
      sends += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    for (let i = 0; i < 4; i += 1) {
      const response = await handleAuth(
        new Request("http://localhost/api/auth/forgot-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "capreset@example.com" }),
        }),
        "forgot-password",
      );
      assert.equal(response.status, 200);
    }
    assert.equal(sends, 3);
  });

  test("OAuth discovery, PKCE, and MCP tools stay inside one account", async () => {
    const resource = protectedResourceMetadata(new Request("http://localhost/.well-known/oauth-protected-resource"));
    const server = authorizationServerMetadata(new Request("http://localhost/.well-known/oauth-authorization-server"));
    const resourceBody = (await resource.json()) as { resource: string; authorization_servers: string[] };
    const serverBody = (await server.json()) as { code_challenge_methods_supported: string[]; registration_endpoint: string };
    assert.equal(resourceBody.resource, "http://localhost/mcp");
    assert.deepEqual(serverBody.code_challenge_methods_supported, ["S256"]);
    assert.match(serverBody.registration_endpoint, /\/register$/);

    const registered = await registerClient(
      new Request("http://localhost/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
      }),
    );
    assert.equal(registered.status, 201);
    const client = (await registered.json()) as { client_id: string };

    const rejected = await registerClient(
      new Request("http://localhost/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://evil.example/callback"] }),
      }),
    );
    assert.equal(rejected.status, 400);

    for (const redirect of [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://grok.com/connectors/oauth/callback",
      "http://localhost:3118/callback",
    ]) {
      const allowed = await registerClient(
        new Request("http://localhost/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_name: "Connector", redirect_uris: [redirect] }),
        }),
      );
      assert.equal(allowed.status, 201);
    }

    const alice = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "oauth-a@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const bob = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "oauth-b@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const aliceCookie = alice.headers.get("set-cookie")?.split(";")[0] ?? "";
    const bobCookie = bob.headers.get("set-cookie")?.split(";")[0] ?? "";
    await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({ action: "save", content: "Alice launch code", kind: "decision", project: "apollo" }),
      }),
    );

    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const approved = await consent(
      new Request("http://localhost/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({
          client_id: client.client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          state: "state-1",
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: "mcp:tools offline_access",
        }),
      }),
    );
    assert.equal(approved.status, 200);
    const redirect = new URL(((await approved.json()) as { redirect: string }).redirect);
    assert.equal(redirect.searchParams.get("state"), "state-1");
    const code = redirect.searchParams.get("code") ?? "";

    const bad = await tokenEndpoint(
      new Request("http://localhost/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: "wrong-verifier-wrong-verifier-wrong-ver",
          client_id: client.client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        }),
      }),
    );
    assert.equal(bad.status, 400);

    const approvedAgain = await consent(
      new Request("http://localhost/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({
          client_id: client.client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          state: "state-2",
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: "mcp:tools offline_access",
        }),
      }),
    );
    const code2 = new URL(((await approvedAgain.json()) as { redirect: string }).redirect).searchParams.get("code") ?? "";
    const issued = await tokenEndpoint(
      new Request("http://localhost/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        }),
      }),
    );
    assert.equal(issued.status, 200);
    const tokens = (await issued.json()) as { access_token: string; refresh_token: string };
    assert.match(tokens.access_token, /^nxa_/);
    assert.match(tokens.refresh_token, /^nxf_/);
    const stored = await sql<{ access_hash: string }>("select access_hash from oauth_tokens");
    assert.equal(stored.some((row) => row.access_hash === tokens.access_token), false);

    const listed = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const tools = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
    assert.deepEqual(tools, ["search_memory", "get_project_context", "save_memory", "list_recent_decisions", "get_memory", "complete_handoff", "get_connection_id"]);

    const found = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_recent_decisions", arguments: { project: "apollo" } },
        }),
      }),
    );
    assert.match(((await found.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "", /Alice launch code/);

    const bobToken = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: bobCookie },
        body: JSON.stringify({ action: "mcp-create", name: "Bob" }),
      }),
    );
    const bobBearer = ((await bobToken.json()) as { token: string }).token;
    const leaked = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${bobBearer}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search_memory", arguments: { query: "Alice" } },
        }),
      }),
    );
    assert.equal((((await leaked.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "").includes("Alice launch code"), false);

    const badDeny = await denyConsent(
      new Request("http://localhost/api/oauth/deny", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({
          client_id: client.client_id,
          redirect_uri: "https://evil.example/callback",
          state: "state-deny",
        }),
      }),
    );
    assert.equal(badDeny.status, 400);

    const denied = await handleMcp(new Request("http://localhost/mcp", { method: "POST", body: "{}" }));
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate") ?? "", /resource_metadata=/);

    const identify = async (token:string) => {
      const res = await handleMcp(new Request("http://localhost/mcp", {
        method:"POST",headers:{authorization:"Bearer "+token},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_connection_id"}})
      }));
      if (res.status===401) return null;
      return JSON.parse((await res.json()).result.content[0].text).connection_id;
    };
    const connection = await identify(tokens.access_token);
    assert.match(connection,/^oauth:[A-Za-z0-9_-]{24}$/);
    const refreshed = await tokenEndpoint(
      new Request("http://localhost/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
      }),
    );
    assert.equal(refreshed.status, 200);
    assert.equal(await identify(tokens.access_token),null);
    assert.equal(await identify((await refreshed.json()).access_token),connection);
  });

  test("legacy chat routes are gone, query reset tokens are ignored, and duplicate signup stays generic", async () => {
    assert.equal(chatGone().status, 410);
    assert.equal(sessionGone().status, 410);
    assert.equal(openRouterGone().status, 410);
    assert.equal(resetTokenFromLocation("https://nexusbrain.apps.grok.bot/?reset_token=leaked"), null);
    assert.equal(resetTokenFromLocation("https://nexusbrain.apps.grok.bot/#reset_token=kept"), "kept");

    const first = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "generic@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const second = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "generic@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("set-cookie"), null);
    const body = (await second.json()) as { message?: string; error?: string; recoveryCode?: string };
    assert.equal(body.message, "If that email can be used for a new account, sign in to continue.");
    assert.equal(body.error, undefined);
    assert.equal(body.recoveryCode, undefined);
  });

  test("for-grok memories dispatch once, skip loops, and stay user-scoped", async () => {
    assert.equal(hasTag("ops, for-grok, later", "for-grok"), true);
    assert.equal(hasTag("for-grok-bot", "for-grok"), false);
    assert.equal(shouldDispatchHandoff("for-grok", "manual"), true);
    assert.equal(shouldDispatchHandoff("note about for-grok", "manual"), false);
    assert.equal(shouldDispatchHandoff("for-grok", "grok-bot"), false);
    assert.equal(shouldDispatchHandoff("for-grok, handoff-result", "manual"), false);
    assert.equal(shouldDispatchHandoff("for-grok,handoff-completed", "manual"), false);

    const signup = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "handoff@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const userId = ((await signup.json()) as { user: { id: string } }).user.id;
    const other = await handleAuth(
      new Request("http://localhost/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "handoff-b@example.com", password: "correct-horse", confirm: "correct-horse" }),
      }),
      "signup",
    );
    const otherId = ((await other.json()) as { user: { id: string } }).user.id;
    const cookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    const tokenRes = await handleBrain(
      new Request("http://localhost/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ action: "mcp-create", name: "Grok" }),
      }),
    );
    const bearer = ((await tokenRes.json()) as { token: string }).token;

    const calls: { url: string; auth: string; body: string }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization") ?? "",
        body: String(init?.body ?? ""),
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const unset = await saveMemory(userId, { content: "No webhook yet", kind: "fact", tags: "for-grok", project: "nexus" });
    assert.equal("id" in unset, true);
    assert.equal(calls.length, 0);

    process.env.GROK_HANDOFF_WEBHOOK_URL = "https://hooks.example.test/grok";
    process.env.GROK_HANDOFF_WEBHOOK_SECRET = "handoff-secret-not-for-logs";
    const content = "📝".repeat(24000);
    const longNote = await saveMemory(userId, {content});
    assert.ok("id" in longNote);
    const read = await getMemory(userId,longNote.id);
    assert.ok(read);
    assert.equal(read.body,content);
    const preview = previewMemory(read);
    assert.ok("preview" in preview && preview.preview);
    assert.equal(Array.from(preview.text).length,1200);
    assert.equal(preview.search_full, "id:" + longNote.id);
    assert.ok("error" in await saveMemory(userId,{content:content+"x"}));
    assert.equal(await updateNote(userId,longNote.id,{content:content+"x"}),false);
    assert.equal((await getMemory(userId,longNote.id))?.body,content);
    const sample = { content: "Saved locally", kind: "fact", tags: "for-grok", project: "nexus" };
    await saveMemory(userId, sample);
    process.env.GROK_HANDOFF_OWNER_ID = userId;
    await saveMemory(otherId, sample);
    await saveMemory(userId, { ...sample, project: "invalid slug" });
    assert.equal(calls.length, 0);
    const saved = await saveMemory(userId, {
      content: "Please brief Grok",
      kind: "decision",
      tags: "ops, for-grok",
      project: "nexus",
      source: "manual",
    });
    assert.equal("id" in saved, true);
    const memoryId = "id" in saved ? saved.id : "";
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://hooks.example.test/grok");
    assert.equal(calls[0]?.auth, "Bearer handoff-secret-not-for-logs");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { memory_id: memoryId, project_id: "nexus" });
    assert.equal(JSON.stringify(calls).includes("handoff-secret-not-for-logs"), true);

    await saveMemory(userId, { content: "Substring tag", kind: "fact", tags: "for-grok-bot", project: "nexus" });
    await saveMemory(userId, { content: "Body mentions for-grok only", kind: "fact", tags: "ops", project: "nexus" });
    await saveMemory(userId, { content: "Loop source", kind: "fact", tags: "for-grok", project: "nexus", source: "grok-bot" });
    await saveMemory(userId, { content: "Loop result", kind: "fact", tags: "for-grok, handoff-result", project: "nexus" });
    assert.equal(calls.length, 1);

    await sql(
      "insert into memory_proposals (id, user_id, body, kind, project, tags, source, status) values ($1, $2, $3, 'fact', 'nexus', 'for-grok', 'claude', 'pending')",
      ["handoff-pending", userId, "Promote this for Grok"],
    );
    await promotePending(userId);
    assert.equal(calls.length, 2);
    await promotePending(userId);
    assert.equal(calls.length, 2);

    await sql(
      "insert into memory_proposals (id, user_id, body, kind, project, tags, source, status) values ($1, $2, $3, 'fact', 'nexus', 'for-grok', 'manual', 'pending')",
      ["handoff-legacy", userId, "Legacy approval path"],
    );
    const decided = await decideProposal(userId, "handoff-legacy", "approved");
    assert.equal("ok" in decided, true);
    assert.equal(calls.length, 3);

    await sql(
      "insert into memory_proposals (id, user_id, body, kind, project, tags, source, status) values ($1, $2, $3, 'fact', 'nexus', 'for-grok', 'claude', 'pending')",
      ["handoff-brain-legacy", userId, "Brain legacy approval path"],
    );
    const brainDecided = await decideLegacyProposal(userId, "handoff-brain-legacy", "approved");
    assert.equal("ok" in brainDecided, true);
    assert.equal(calls.length, 4);
    const brainNote = await sql<{ tags: string; source: string }>(
      "select tags, source from memory_notes where user_id = $1 and body = $2",
      [userId, "Brain legacy approval path"],
    );
    assert.equal(brainNote[0]?.tags, "for-grok");
    assert.equal(brainNote[0]?.source, "claude");
    const brainAgain = await decideLegacyProposal(userId, "handoff-brain-legacy", "approved");
    assert.equal("error" in brainAgain, true);
    assert.equal(calls.length, 4);

    globalThis.fetch = (async () => {
      calls.push({ url: "fail", auth: "", body: "" });
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    const failed = await saveMemory(userId, { content: "Still saved", kind: "fact", tags: "for-grok", project: "nexus" });
    assert.equal("id" in failed, true);
    const failedId = "id" in failed ? failed.id : "";
    const failedRow = await sql<{ status: string }>("select status from grok_handoff_dispatches where memory_id = $1", [failedId]);
    assert.equal(failedRow[0]?.status, "uncertain");
    const stillThere = await getMemory(userId, failedId);
    assert.equal(stillThere?.body, "Still saved");

    const fetched = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "get_memory", arguments: { id: memoryId } } }),
      }),
    );
    assert.match(((await fetched.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "", /Please brief Grok/);
    assert.equal(await getMemory(otherId, memoryId), null);

    const completed = await handleMcp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "complete_handoff", arguments: { id: memoryId } },
        }),
      }),
    );
    const completedText = ((await completed.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "";
    assert.match(completedText, /handoff-completed/);
    const marked = await completeHandoff(userId, memoryId);
    assert.equal("error" in marked, false);
    assert.equal("tags" in marked && hasTag(marked.tags, "handoff-completed"), true);
    const stolen = await completeHandoff(otherId, memoryId);
    assert.equal("error" in stolen, true);
    const before = calls.length;
    const attempts = await Promise.all(Array.from({length:5},()=>saveMemory(userId,{...sample,content:"same request"})));
    assert.equal(calls.length, before+1);
    assert.equal(attempts.filter(a => "handoff" in a && a.handoff?.status==="duplicate").length,4);
    process.env.GROK_HANDOFF_PAUSED="yes";
    const paused = await saveMemory(userId,sample);
    assert.ok("handoff" in paused && paused.handoff?.manual_prompt);
    delete process.env.GROK_HANDOFF_PAUSED;
    await sql("update grok_handoff_budget set used=10, window_start=now()+interval '1 minute' where user_id=$1", [userId]);
    const limited = await saveMemory(userId, sample);
    assert.ok("id" in limited);
    const rows = await sql<{status:string}>("select status from grok_handoff_dispatches where memory_id=$1", [limited.id]);
    assert.equal(rows[0]?.status, "limited");
    await sql("delete from grok_handoff_budget where user_id=$1",[userId]);
    globalThis.fetch=async()=>new Response("",{status:401});
    for(let i=0;i<2;i++){
      const retry=await saveMemory(userId,sample);
      assert.ok("handoff" in retry && retry.handoff?.status==="failed");
    }
    await sql("update users set password_hash='reset-for-test' where id=$1", [userId]);
    assert.equal((await sql("select id from mcp_tokens where user_id=$1 and revoked_at is null", [userId])).length,0);
  });
});
