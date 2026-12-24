import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "./db";
import { publicOrigin } from "./origin";
import { beginLimit, readLimitedText } from "./limit";
import { readAccount } from "./auth";

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newId(): string {
  return randomBytes(18).toString("base64url");
}

function json(status: number, body: unknown, headers = new Headers()): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(JSON.stringify(body), { status, headers });
}

export function corsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
    },
  });
}

export function protectedResourceMetadata(req: Request): Response {
  const origin = publicOrigin(req);
  return json(200, {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["mcp:tools", "offline_access"],
    bearer_methods_supported: ["header"],
  });
}

export function authorizationServerMetadata(req: Request): Response {
  const origin = publicOrigin(req);
  return json(200, {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp:tools", "offline_access"],
  });
}

const CONNECTOR_HOSTS = [
  "claude.ai",
  "claude.com",
  "anthropic.com",
  "chatgpt.com",
  "openai.com",
  "grok.com",
  "x.ai",
  "grok.bot",
  "cursor.com",
];

function connectorHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return CONNECTOR_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function loopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function allowedRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === "https:") return connectorHost(url.hostname);
    return url.protocol === "http:" && loopbackHost(url.hostname);
  } catch {
    return false;
  }
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const text = await readLimitedText(req, 8_192);
  if (text === null) return null;
  if (!text) return {};
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  }
  return Object.fromEntries(new URLSearchParams(text));
}

export async function registerClient(req: Request): Promise<Response> {
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    const body = await readBody(req);
    if (!body) return json(413, { error: "Request is too large." });
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((item): item is string => typeof item === "string") : [];
    if (!uris.length || uris.length > 5 || uris.some((uri) => !allowedRedirect(uri))) return json(400, { error: "invalid_redirect_uri" });
    const clientId = `nxc_${randomBytes(16).toString("base64url")}`;
    const rawName = typeof body.client_name === "string" ? body.client_name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40) : "";
    const name = rawName || "MCP client";
    await sql("insert into oauth_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)", [
      clientId,
      name,
      JSON.stringify(uris),
    ]);
    return json(201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  } catch {
    return json(400, { error: "invalid_client_metadata" });
  } finally {
    slot.done();
  }
}

async function clientRecord(clientId: string): Promise<{ name: string; redirects: string[] } | null> {
  const rows = await sql<{ client_name: string; redirect_uris: string }>(
    "select client_name, redirect_uris from oauth_clients where client_id = $1",
    [clientId],
  );
  if (!rows[0]) return null;
  try {
    const parsed = JSON.parse(rows[0].redirect_uris) as unknown;
    const redirects = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    return { name: rows[0].client_name, redirects };
  } catch {
    return null;
  }
}

export async function previewClient(clientId: string, redirectUri: string): Promise<{ name: string; redirectUri: string } | null> {
  const client = await clientRecord(clientId);
  if (!client || !client.redirects.includes(redirectUri) || !allowedRedirect(redirectUri)) return null;
  return { name: client.name, redirectUri };
}

export async function issueAuthCode(input: {
  userId: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  method: string;
  state: string;
  scope: string;
}): Promise<{ redirect: string } | { error: string }> {
  if (input.method !== "S256" || !input.challenge || !input.state) return { error: "PKCE S256 and state are required." };
  const client = await clientRecord(input.clientId);
  if (!client || !client.redirects.includes(input.redirectUri) || !allowedRedirect(input.redirectUri)) {
    return { error: "Redirect URI is not registered." };
  }
  const code = randomBytes(24).toString("base64url");
  await sql(
    "insert into oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at) values ($1, $2, $3, $4, $5, $6, now() + interval '5 minutes')",
    [hash(code), input.clientId, input.userId, input.redirectUri, input.challenge, input.scope || "mcp:tools"],
  );
  const url = new URL(input.redirectUri);
  url.searchParams.set("code", code);
  url.searchParams.set("state", input.state);
  return { redirect: url.toString() };
}

export async function denyConsent(req: Request): Promise<Response> {
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    const account = await readAccount(req);
    if (!account) return json(401, { error: "Sign in to connect this AI." });
    const body = await readBody(req);
    if (!body) return json(413, { error: "Request is too large." });
    const clientId = typeof body.client_id === "string" ? body.client_id : "";
    const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
    const state = typeof body.state === "string" ? body.state : "";
    const preview = await previewClient(clientId, redirectUri);
    if (!preview || !state) return json(400, { error: "Redirect URI is not registered." });
    const url = new URL(preview.redirectUri);
    url.searchParams.set("error", "access_denied");
    url.searchParams.set("state", state);
    return json(200, { redirect: url.toString() });
  } finally {
    slot.done();
  }
}

export async function consent(req: Request) {
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    const account = await readAccount(req);
    if (!account) return json(401, { error: "Sign in to connect this AI." });
    const body = await readBody(req);
    if (!body) return json(413, { error: "Request is too large." });
    const result = await issueAuthCode({
      userId: account.id,
      clientId: typeof body.client_id === "string" ? body.client_id : "",
      redirectUri: typeof body.redirect_uri === "string" ? body.redirect_uri : "",
      challenge: typeof body.code_challenge === "string" ? body.code_challenge : "",
      method: typeof body.code_challenge_method === "string" ? body.code_challenge_method : "",
      state: typeof body.state === "string" ? body.state : "",
      scope: typeof body.scope === "string" ? body.scope : "mcp:tools offline_access",
    });
    if ("error" in result) return json(400, result);
    return json(200, result);
  } finally {
    slot.done();
  }
}

function pkceOk(verifier: string, challenge: string): boolean {
  const actual = createHash("sha256").update(verifier).digest("base64url");
  const left = Buffer.from(actual);
  const right = Buffer.from(challenge);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function mintTokens(userId: string, clientId: string, scope: string, connectionId?: string): Promise<Record<string, unknown>> {
  const access = `nxa_${randomBytes(24).toString("base64url")}`;
  const refresh = scope.includes("offline_access") ? `nxf_${randomBytes(24).toString("base64url")}` : null;
  await sql(
    "insert into oauth_tokens (id, user_id, client_id, access_hash, refresh_hash, scope, expires_at, connection_id) values ($1, $2, $3, $4, $5, $6, now() + interval '1 hour', $7)",
    [newId(), userId, clientId, hash(access), refresh ? hash(refresh) : null, scope, connectionId ?? null],
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh ?? undefined,
    scope,
  };
}

export async function tokenEndpoint(req: Request): Promise<Response> {
  const slot = await beginLimit(req, "oauth");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    const body = await readBody(req);
    if (!body) return json(413, { error: "Request is too large." });
    const grant = typeof body.grant_type === "string" ? body.grant_type : "";
    if (grant === "authorization_code") {
      const code = typeof body.code === "string" ? body.code : "";
      const verifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
      const clientId = typeof body.client_id === "string" ? body.client_id : "";
      const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
      const rows = await sql<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; scope: string }>(
        "update oauth_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning client_id, user_id, redirect_uri, code_challenge, scope",
        [hash(code)],
      );
      const row = rows[0];
      if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri || !pkceOk(verifier, row.code_challenge)) {
        return json(400, { error: "invalid_grant" });
      }
      return json(200, await mintTokens(row.user_id, row.client_id, row.scope));
    }
    if (grant === "refresh_token") {
      const refresh = typeof body.refresh_token === "string" ? body.refresh_token : "";
      const clientId = typeof body.client_id === "string" ? body.client_id : "";
      const rows = await sql<{ id: string; user_id: string; client_id: string; scope: string }>(
        "update oauth_tokens set revoked_at = now() where refresh_hash = $1 and client_id = $2 and revoked_at is null returning coalesce(connection_id,id) as id, user_id, client_id, scope",
        [hash(refresh), clientId],
      );
      const row = rows[0];
      if (!row) return json(400, { error: "invalid_grant" });
      return json(200, await mintTokens(row.user_id, row.client_id, row.scope, row.id));
    }
    return json(400, { error: "unsupported_grant_type" });
  } catch {
    return json(400, { error: "invalid_request" });
  } finally {
    slot.done();
  }
}

export async function identityForAccessToken(token: string) {
  if (!token.startsWith("nxa_") || token.length < 20) return null;
  const rows = await sql<{ user_id: string; connection_id: string }>(
    "update oauth_tokens set last_used_at = now() where access_hash = $1 and revoked_at is null and expires_at > now() returning user_id, coalesce(connection_id,id) as connection_id",
    [hash(token)],
  );
  const row = rows[0];
  return row ? {userId: row.user_id, connectionId: "oauth:" + row.connection_id} : null;
}

export { CODE_TTL_MS, REFRESH_TTL_MS };
