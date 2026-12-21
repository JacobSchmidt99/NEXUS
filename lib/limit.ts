import { randomBytes } from "node:crypto";
import { sql } from "./db";

const WINDOW_MS = 60_000;
const KEY_MAX = 4_000;

const LIMITS = {
  chat: { max: 20, concurrent: 3 },
  session: { max: 20, concurrent: 4 },
  oauth: { max: 15, concurrent: 4 },
  auth: { max: 10, concurrent: 3 },
  brain: { max: 40, concurrent: 6 },
  mcp: { max: 40, concurrent: 6 },
} as const;

type Kind = keyof typeof LIMITS;

type Bucket = {
  hits: number[];
  active: number;
};

const buckets = new Map<string, Bucket>();

export async function resetLimits(): Promise<void> {
  buckets.clear();
  await sql("delete from rate_events").catch(() => undefined);
}

export function clientKey(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded.slice(0, 80);
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real.slice(0, 80);
  return "local";
}

function sweep(now: number): void {
  for (const [key, bucket] of buckets) {
    bucket.hits = bucket.hits.filter((at) => now - at < WINDOW_MS);
    if (bucket.hits.length === 0 && bucket.active === 0) buckets.delete(key);
  }
  while (buckets.size > KEY_MAX) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

function bucketFor(key: string, now: number): Bucket {
  sweep(now);
  const existing = buckets.get(key);
  if (existing) {
    existing.hits = existing.hits.filter((at) => now - at < WINDOW_MS);
    return existing;
  }
  const created = { hits: [] as number[], active: 0 };
  buckets.set(key, created);
  return created;
}

export async function beginLimit(
  req: Request,
  kind: Kind,
  now = Date.now(),
): Promise<{ ok: true; done: () => void } | { ok: false }> {
  const key = `${kind}:${clientKey(req)}`;
  const limit = LIMITS[kind];
  const bucket = bucketFor(key, now);
  if (bucket.active >= limit.concurrent || bucket.hits.length >= limit.max) return { ok: false };

  try {
    await sql("delete from rate_events where at < $1", [now - WINDOW_MS]);
    const rows = await sql<{ n: string }>("select count(*)::text as n from rate_events where bucket = $1 and at > $2", [
      key,
      now - WINDOW_MS,
    ]);
    if (Number(rows[0]?.n ?? 0) >= limit.max) return { ok: false };
    await sql("insert into rate_events (id, bucket, at) values ($1, $2, $3)", [
      randomBytes(12).toString("base64url"),
      key,
      now,
    ]);
  } catch {
    // Local memory still caps a single process if the shared table is unavailable.
  }

  bucket.hits.push(now);
  bucket.active += 1;
  let released = false;
  return {
    ok: true,
    done: () => {
      if (released) return;
      released = true;
      const current = buckets.get(key);
      if (!current) return;
      current.active = Math.max(0, current.active - 1);
    },
  };
}

export function bodyTooLarge(req: Request, maxBytes: number): boolean {
  const raw = req.headers.get("content-length");
  if (!raw) return false;
  const size = Number(raw);
  return Number.isFinite(size) && size > maxBytes;
}

export async function readLimitedText(req: Request, maxBytes: number): Promise<string | null> {
  if (bodyTooLarge(req, maxBytes)) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export async function readLimitedJson(req: Request, maxBytes: number): Promise<unknown | null> {
  const text = await readLimitedText(req, maxBytes);
  if (text === null) return null;
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}
