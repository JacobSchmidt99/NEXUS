import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CATALOG } from "./catalog";
import { PROVIDERS, type ProviderId, type PublicProvider, type PublicSession, type SessionData, type UsageRow } from "./types";

export const SESSION_COOKIE = "nexus_session";
export const PKCE_COOKIE = "nexus_pkce";

const SESSION_MAX_AGE = 60 * 60 * 24 * 30;
const PKCE_MAX_AGE = 60 * 10;

const pending = new Map<string, Partial<Record<ProviderId, { input: number; output: number }>>>();
const PENDING_MAX = 2_000;

let processDevKey: Buffer | null = null;

export function resetPending(): void {
  pending.clear();
}

export function requireSessionSecret(): void {
  if (process.env.NODE_ENV !== "production") return;
  const secret = process.env.SESSION_SECRET?.trim() ?? "";
  if (secret.length < 16) throw new Error("SESSION_SECRET is required");
}

function secretKey(): Buffer {
  const secret = process.env.SESSION_SECRET?.trim();
  if (secret) return createHash("sha256").update(secret).digest();
  if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET is required");
  }
  if (!processDevKey) processDevKey = randomBytes(32);
  return processDevKey;
}

export function seal(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${Buffer.concat([iv, tag, ciphertext]).toString("base64url")}`;
}

export function open(token: string): unknown {
  if (!token.startsWith("v1.")) return null;
  try {
    const raw = Buffer.from(token.slice(3), "base64url");
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", secretKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message.includes("SESSION_SECRET")) throw error;
    return null;
  }
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function blankSession(): SessionData {
  return { id: randomBytes(18).toString("base64url"), keys: {}, usage: {} };
}

export function parseSession(value: unknown): SessionData | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { id?: unknown; keys?: unknown; usage?: unknown };
  if (typeof record.id !== "string" || record.id.length < 8 || record.id.length > 80) return null;
  const keys: SessionData["keys"] = {};
  if (record.keys && typeof record.keys === "object") {
    for (const id of PROVIDERS) {
      const stored = (record.keys as Record<string, unknown>)[id];
      if (typeof stored === "string" && stored.length > 0 && stored.length <= 400) keys[id] = stored;
    }
  }
  const usage: SessionData["usage"] = {};
  if (record.usage && typeof record.usage === "object") {
    for (const id of PROVIDERS) {
      const row = (record.usage as Record<string, unknown>)[id];
      if (!row || typeof row !== "object") continue;
      const input = (row as { input?: unknown }).input;
      const output = (row as { output?: unknown }).output;
      if (typeof input !== "number" || typeof output !== "number") continue;
      if (input < 0 || output < 0 || input > 1e12 || output > 1e12) continue;
      usage[id] = { input: Math.floor(input), output: Math.floor(output) };
    }
  }
  return { id: record.id, keys, usage };
}

export function credential(session: SessionData, id: ProviderId): string | undefined {
  const fromSession = session.keys[id]?.trim();
  return fromSession || undefined;
}

export function keyProblem(key: string): string | null {
  const trimmed = key.trim();
  if (trimmed.length < 12 || trimmed.length > 400 || /\s/.test(trimmed)) return "That key does not look valid.";
  return null;
}

export function detectProvider(key: string): ProviderId | null {
  const trimmed = key.trim();
  if (trimmed.startsWith("xai-")) return "xai";
  if (trimmed.startsWith("sk-ant-")) return "anthropic";
  if (trimmed.startsWith("sk-or-v1-")) return "openrouter";
  if (trimmed.startsWith("AIza")) return "gemini";
  if (trimmed.startsWith("sk-")) return "openai";
  return null;
}

export function usageRows(providers: PublicProvider[], usage: SessionData["usage"]): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const provider of providers) {
    const row = usage[provider.id] ?? { input: 0, output: 0 };
    if (!provider.connected && row.input === 0 && row.output === 0) continue;
    rows.push({ id: provider.id, label: provider.label, input: row.input, output: row.output });
  }
  return rows;
}

export function toPublic(session: SessionData): PublicSession {
  const providers: PublicProvider[] = PROVIDERS.map((id) => {
    const hasSession = Boolean(session.keys[id]);
    const source = hasSession ? "session" : null;
    return {
      id,
      label: CATALOG[id].label,
      connected: source !== null,
      source,
      env: false,
      models: CATALOG[id].models.map((model) => ({ id: model.id, label: model.label, short: model.short })),
    };
  });
  return {
    providers,
    connectedCount: providers.filter((provider) => provider.connected).length,
    usage: usageRows(providers, session.usage),
  };
}

export function addPending(id: string, provider: ProviderId, input: number, output: number): void {
  if (!Number.isFinite(input) || !Number.isFinite(output)) return;
  const safeIn = Math.max(0, Math.round(input));
  const safeOut = Math.max(0, Math.round(output));
  if (safeIn === 0 && safeOut === 0) return;
  const bucket = pending.get(id) ?? {};
  const prev = bucket[provider] ?? { input: 0, output: 0 };
  bucket[provider] = { input: prev.input + safeIn, output: prev.output + safeOut };
  pending.set(id, bucket);
  while (pending.size > PENDING_MAX) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
}

export function flushPending(session: SessionData): boolean {
  const bucket = pending.get(session.id);
  if (!bucket) return false;
  for (const id of PROVIDERS) {
    const extra = bucket[id];
    if (!extra) continue;
    const prev = session.usage[id] ?? { input: 0, output: 0 };
    session.usage[id] = { input: prev.input + extra.input, output: prev.output + extra.output };
  }
  pending.delete(session.id);
  return true;
}

export function readCookies(req: Request): Map<string, string> {
  const map = new Map<string, string>();
  const header = req.headers.get("cookie");
  if (!header) return map;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value when it is not percent-encoded.
    }
    map.set(name, value);
  }
  return map;
}

export function requestIsSecure(req: Request): boolean {
  if (process.env.NODE_ENV === "production") return true;
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwarded) return forwarded === "https";
  return new URL(req.url).protocol === "https:";
}

export function externalOrigin(req: Request): string {
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || url.host;
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

export function serializeCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function loadSession(req: Request): { session: SessionData; fresh: boolean } {
  const token = readCookies(req).get(SESSION_COOKIE);
  if (token) {
    const parsed = parseSession(open(token));
    if (parsed) return { session: parsed, fresh: false };
  }
  return { session: blankSession(), fresh: true };
}

export function sessionCookie(session: SessionData, req: Request): string {
  return serializeCookie(SESSION_COOKIE, seal(session), SESSION_MAX_AGE, requestIsSecure(req));
}

export type PkceBag = { verifier: string; state: string; exp: number };

export function pkceCookie(bag: PkceBag, req: Request): string {
  return serializeCookie(PKCE_COOKIE, seal(bag), PKCE_MAX_AGE, requestIsSecure(req));
}

export function clearCookie(name: string, req: Request): string {
  return serializeCookie(name, "", 0, requestIsSecure(req));
}

export function readPkce(req: Request, now = Date.now()): PkceBag | null {
  const token = readCookies(req).get(PKCE_COOKIE);
  if (!token) return null;
  const value = open(token);
  if (!value || typeof value !== "object") return null;
  const bag = value as Partial<PkceBag>;
  if (typeof bag.verifier !== "string" || typeof bag.state !== "string" || typeof bag.exp !== "number") return null;
  if (bag.exp < now || bag.verifier.length < 20 || bag.state.length < 8) return null;
  return { verifier: bag.verifier, state: bag.state, exp: bag.exp };
}

export function cookieValue(header: string): string {
  const pair = header.split(";")[0] ?? "";
  const index = pair.indexOf("=");
  const raw = index === -1 ? "" : pair.slice(index + 1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
