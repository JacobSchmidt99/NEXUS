import { readAccount } from "./auth";
import { appendTurn, approvedMemoryText, deleteConnection, loadConnections, saveConnection } from "./brain";
import { beginLimit, readLimitedJson } from "./limit";
import { executeChat, resolveLanes, sanitizeMessages, streamCompletion, type ChatTarget } from "./llm";
import { createPkce, exchangeOpenRouterCode, openRouterAuthorizeUrl } from "./pkce";
import {
  PKCE_COOKIE,
  addPending,
  clearCookie,
  externalOrigin,
  flushPending,
  detectProvider,
  keyProblem,
  loadSession,
  pkceCookie,
  readPkce,
  safeEqual,
  sessionCookie,
  toPublic,
} from "./session";
import { createEmitter } from "./sse";
import { PROVIDERS, isProvider, type ProviderId, type SessionData } from "./types";

const VERIFY: Record<ProviderId, { url: string; headers: (key: string) => Record<string, string> }> = {
  openrouter: {
    url: "https://openrouter.ai/api/v1/key",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  xai: {
    url: "https://api.x.ai/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
};

const SESSION_BODY_MAX = 8_192;
const CHAT_BODY_MAX = 256_000;

function json(status: number, body: unknown, headers = new Headers()): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function tooMany(): Response {
  return json(429, { error: "Too many requests. Try again in a moment." });
}

function secretError(error: unknown): Response | null {
  if (error instanceof Error && error.message.includes("SESSION_SECRET")) {
    return json(500, { error: "Server is missing SESSION_SECRET" });
  }
  return null;
}

function parseTarget(value: unknown): ChatTarget | null {
  if (!value || typeof value !== "object") return null;
  const target = value as { type?: unknown; provider?: unknown; model?: unknown; models?: unknown };
  if (target.type === "all") {
    const models: Partial<Record<ProviderId, string>> = {};
    if (target.models && typeof target.models === "object") {
      for (const id of PROVIDERS) {
        const model = (target.models as Record<string, unknown>)[id];
        if (typeof model === "string") models[id] = model;
      }
    }
    return { type: "all", models };
  }
  if (target.type === "one" && isProvider(target.provider) && typeof target.model === "string") {
    return { type: "one", provider: target.provider, model: target.model };
  }
  return null;
}

export async function handleSession(req: Request): Promise<Response> {
  const limited = await beginLimit(req, "session");
  if (!limited.ok) return tooMany();
  try {
    if (req.method === "GET") return await readPublic(req);
    if (req.method === "POST") return await saveKey(req);
    if (req.method === "DELETE") return await removeKey(req);
    return json(405, { error: "Method not allowed" });
  } catch (error) {
    return secretError(error) ?? json(500, { error: "Request failed" });
  } finally {
    limited.done();
  }
}

async function hydrateSession(req: Request): Promise<{ session: SessionData; fresh: boolean; userId: string | null }> {
  const loaded = loadSession(req);
  const account = await readAccount(req);
  if (!account) return { ...loaded, userId: null };
  loaded.session.keys = await loadConnections(account.id);
  return { session: loaded.session, fresh: loaded.fresh, userId: account.id };
}

async function readPublic(req: Request): Promise<Response> {
  const { session, fresh } = await hydrateSession(req);
  const flushed = flushPending(session);
  const headers = new Headers();
  if (fresh || flushed) headers.append("Set-Cookie", sessionCookie(session, req));
  return json(200, toPublic(session), headers);
}

async function saveKey(req: Request): Promise<Response> {
  let payload: unknown;
  try {
    payload = await readLimitedJson(req, SESSION_BODY_MAX);
    if (payload === null) return json(413, { error: "Request is too large." });
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  if (!payload || typeof payload !== "object") return json(400, { error: "Invalid request" });
  const key = (payload as { key?: unknown }).key;
  if (typeof key !== "string") return json(400, { error: "Missing key" });
  const problem = keyProblem(key);
  if (problem) return json(400, { error: problem });
  const detected = detectProvider(key);
  if (!detected) return json(400, { error: "Could not tell which provider that key belongs to." });
  const rejected = await verifyKey(detected, key.trim());
  if (rejected) return json(400, { error: rejected });
  const { session, userId } = await hydrateSession(req);
  flushPending(session);
  session.keys[detected] = key.trim();
  if (userId) await saveConnection(userId, detected, key.trim());
  const headers = new Headers();
  if (!userId) headers.append("Set-Cookie", sessionCookie(session, req));
  return json(200, toPublic(session), headers);
}

async function verifyKey(provider: ProviderId, key: string): Promise<string | null> {
  const check = VERIFY[provider];
  try {
    const response = await fetch(check.url, {
      headers: check.headers(key),
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return null;
    if (response.status === 401 || response.status === 403) return "That key was rejected.";
    return "Could not verify that key.";
  } catch {
    return "Could not verify that key.";
  }
}

async function removeKey(req: Request): Promise<Response> {
  const provider = new URL(req.url).searchParams.get("provider");
  if (!isProvider(provider)) return json(400, { error: "Unknown provider" });
  const { session, userId } = await hydrateSession(req);
  flushPending(session);
  delete session.keys[provider];
  if (userId) await deleteConnection(userId, provider);
  const headers = new Headers();
  if (!userId) headers.append("Set-Cookie", sessionCookie(session, req));
  return json(200, toPublic(session), headers);
}

export async function handleChat(req: Request): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  const slot = await beginLimit(req, "chat");
  if (!slot.ok) return tooMany();
  let payload: unknown;
  try {
    payload = await readLimitedJson(req, CHAT_BODY_MAX);
    if (payload === null) {
      slot.done();
      return json(413, { error: "Request is too large." });
    }
  } catch {
    slot.done();
    return json(400, { error: "Invalid JSON" });
  }
  if (!payload || typeof payload !== "object") {
    slot.done();
    return json(400, { error: "Invalid request" });
  }
  const body = payload as {
    prompt?: unknown;
    collaborate?: unknown;
    target?: unknown;
    history?: unknown;
    includeMemory?: unknown;
    conversationId?: unknown;
  };
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    slot.done();
    return json(400, { error: "Write a message first." });
  }
  const prompt = body.prompt.trim().slice(0, 16_000);
  const target = parseTarget(body.target);
  if (!target) {
    slot.done();
    return json(400, { error: "Unknown target" });
  }

  let session: SessionData;
  let setCookie: string | null = null;
  let userId: string | null = null;
  let memory = "";
  try {
    const loaded = await hydrateSession(req);
    session = loaded.session;
    userId = loaded.userId;
    const flushed = flushPending(session);
    if ((loaded.fresh || flushed) && !userId) setCookie = sessionCookie(session, req);
    if (userId && body.includeMemory === true) memory = await approvedMemoryText(userId);
  } catch (error) {
    slot.done();
    return secretError(error) ?? json(500, { error: "Request failed" });
  }

  const resolved = resolveLanes(session, target);
  if ("error" in resolved) {
    slot.done();
    return json(400, { error: resolved.error });
  }

  const histories: Partial<Record<ProviderId, ReturnType<typeof sanitizeMessages>>> = {};
  if (body.history && typeof body.history === "object") {
    for (const lane of resolved.lanes) {
      histories[lane.provider] = sanitizeMessages((body.history as Record<string, unknown>)[lane.provider]);
    }
  }

  const encoder = new TextEncoder();
  const referer = externalOrigin(req);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = createEmitter((bytes) => controller.enqueue(bytes));
      try {
        controller.enqueue(encoder.encode(": nexus\n\n"));
        const finals: string[] = [];
        await executeChat({
          lanes: resolved.lanes,
          histories,
          prompt,
          collaborate: body.collaborate === true,
          memory,
          signal: req.signal,
          emit: async (event, data) => {
            if (event === "delta" && (data.phase === "final" || data.phase === "chat") && typeof data.text === "string") {
              finals.push(data.text);
            }
            await emit(event, data);
          },
          onUsage: (provider, input, output) => addPending(session.id, provider, input, output),
          complete: (args) => streamCompletion({ ...args, referer }),
        });
        if (userId && typeof body.conversationId === "string" && body.conversationId) {
          await appendTurn(userId, body.conversationId, prompt, finals.join(""));
        }
      } catch {
        if (!req.signal.aborted) {
          try {
            await emit("error", { message: "Chat failed" });
          } catch {
            // The client already stopped reading.
          }
        }
      } finally {
        if (req.signal.aborted) {
          try {
            await emit("stopped", {});
          } catch {
            // The client already stopped reading.
          }
        }
        try {
          await emit("end", {});
        } catch {
          // The client already stopped reading.
        }
        try {
          controller.close();
        } catch {
          // The stream is already closed.
        }
        slot.done();
      }
    },
  });

  const headers = new Headers({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(stream, { headers });
}

export async function handleOpenRouterStart(req: Request): Promise<Response> {
  if (req.method !== "GET") return json(405, { error: "Method not allowed" });
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return tooMany();
  try {
    const pkce = createPkce();
    const callback = `${externalOrigin(req)}/api/openrouter/callback`;
    const url = openRouterAuthorizeUrl({ callbackUrl: callback, challenge: pkce.challenge, state: pkce.state });
    const headers = new Headers({
      Location: url.toString(),
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      pkceCookie({ verifier: pkce.verifier, state: pkce.state, exp: Date.now() + 10 * 60 * 1000 }, req),
    );
    return new Response(null, { status: 302, headers });
  } catch (error) {
    return secretError(error) ?? json(500, { error: "Request failed" });
  } finally {
    slot.done();
  }
}

export async function handleOpenRouterCallback(req: Request): Promise<Response> {
  if (req.method !== "GET") return json(405, { error: "Method not allowed" });
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return tooMany();
  const url = new URL(req.url);
  const origin = externalOrigin(req);
  const fail = (notice: string) => {
    const headers = new Headers({
      Location: `${origin}/?notice=${notice}`,
      "Cache-Control": "no-store",
    });
    headers.append("Set-Cookie", clearCookie(PKCE_COOKIE, req));
    return new Response(null, { status: 302, headers });
  };

  try {
    if (url.searchParams.get("error")) return fail("openrouter_failed");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const bag = readPkce(req);
    if (!code || !state || !bag || !safeEqual(bag.state, state)) return fail("openrouter_state");
    const key = await exchangeOpenRouterCode(code, bag.verifier);
    const { session, userId } = await hydrateSession(req);
    flushPending(session);
    session.keys.openrouter = key;
    if (userId) await saveConnection(userId, "openrouter", key);
    const headers = new Headers({
      Location: `${origin}/?notice=openrouter`,
      "Cache-Control": "no-store",
    });
    if (!userId) headers.append("Set-Cookie", sessionCookie(session, req));
    headers.append("Set-Cookie", clearCookie(PKCE_COOKIE, req));
    return new Response(null, { status: 302, headers });
  } catch (error) {
    return secretError(error) ?? fail("openrouter_failed");
  } finally {
    slot.done();
  }
}
