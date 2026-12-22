import { sql } from "./db";

const TIMEOUT_MS = 4_000;
const SKIP_TAGS = ["handoff-result", "handoff-completed"] as const;

export function tagTokens(tags: string): string[] {
  return tags
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function hasTag(tags: string, name: string): boolean {
  return tagTokens(tags).includes(name);
}

export function shouldDispatchHandoff(tags: string, source: string): boolean {
  if (!hasTag(tags, "for-grok")) return false;
  if (source.trim() === "grok-bot") return false;
  return !SKIP_TAGS.some((tag) => hasTag(tags, tag));
}

function handoffConfig(): { url: string; secret: string } | null {
  const url = process.env.GROK_HANDOFF_WEBHOOK_URL?.trim() ?? "";
  const secret = process.env.GROK_HANDOFF_WEBHOOK_SECRET?.trim() ?? "";
  if (!url || !secret) return null;
  return { url, secret };
}

export async function dispatchGrokHandoff(input: {
  memoryId: string;
  userId: string;
  project: string;
  tags: string;
  source: string;
}): Promise<void> {
  try {
    if (!shouldDispatchHandoff(input.tags, input.source)) return;
    const config = handoffConfig();
    if (!config) return;
    const claimed = await sql<{ memory_id: string }>(
      `insert into grok_handoff_dispatches (memory_id, user_id, project, status)
       values ($1, $2, $3, 'pending')
       on conflict (memory_id) do nothing
       returning memory_id`,
      [input.memoryId, input.userId, input.project],
    );
    if (!claimed.length) return;
    try {
      const response = await fetch(config.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memory_id: input.memoryId, project_id: input.project }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await sql("update grok_handoff_dispatches set status = $1, updated_at = now() where memory_id = $2", [
        response.ok ? "sent" : "failed",
        input.memoryId,
      ]);
    } catch {
      await sql("update grok_handoff_dispatches set status = 'failed', updated_at = now() where memory_id = $1", [
        input.memoryId,
      ]).catch(() => undefined);
    }
  } catch {
    // A webhook failure must never undo or fail the memory save.
  }
}
