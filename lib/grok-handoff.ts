import { createHash } from "node:crypto";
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
  body: string;
}, reviewToken?: string) {
  const owner = process.env.GROK_HANDOFF_OWNER_ID?.trim();
  if (!owner || input.userId !== owner || !shouldDispatchHandoff(input.tags, input.source)) return;
  const project = input.project.toLowerCase();
  const report = (status: string) => ({
    status,
    ...(status === "sent" ? {} : {
      manual_prompt: ["uncertain", "duplicate"].includes(status)
        ? "Check Grok's history before resending. The original request may already have started."
        : "Ask Grok manually to review NEXUS memory " + input.memoryId,
    }),
  });
  let release: undefined | (() => Promise<unknown>);
  async function finish(status: string) {
    if (status === "limited" || status === "failed") await release?.();
    await sql("update grok_handoff_dispatches set status=$1,updated_at=now() where memory_id=$2", [status,input.memoryId]);
    return report(status);
  }
  let attempted = false;
  try {
    const claimed = await sql(
      `insert into grok_handoff_dispatches(memory_id,user_id,project,status)
       select id,user_id,project,'pending' from active_memories
       where id=$1 and user_id=$2 and project=$3
       on conflict do nothing returning memory_id`, [input.memoryId,owner,input.project]);
    if (!claimed.length) return report("duplicate");
    if ((await sql("select 1 from sky_pauses where user_id=$1 and agent='grok'",[owner])).length) return await finish("disabled");
    const config = handoffConfig();
    if (!config || process.env.GROK_HANDOFF_PAUSED === "yes") return await finish("disabled");
    if (project && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(project)) return await finish("invalid_project");
    const endpoint = new URL(config.url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) return await finish("invalid_url");
    const fingerprint = createHash("sha256").update(JSON.stringify([project,input.body.trim()])).digest("hex");
    await sql("delete from grok_recent where owner_id=$1 and claimed_at < now()-interval '1 day'",[owner]);
    const unique = await sql<{ claim: string }>(
      `insert into grok_recent as r(owner_id,fingerprint) values($1,$2)
       on conflict(owner_id,fingerprint) do update set claimed_at=now()
       where r.claimed_at <= now()-interval '60 seconds' returning claimed_at::text as claim`, [owner,fingerprint]);
    if (!unique.length) return await finish("duplicate");
    release = () => sql("delete from grok_recent where owner_id=$1 and fingerprint=$2 and claimed_at=$3::timestamptz", [owner,fingerprint,unique[0].claim]);
      const budget = await sql(
        `insert into grok_handoff_budget as b (user_id, window_start, used)
         values ($1, date_trunc('minute', now()), 1)
         on conflict (user_id) do update set
           used = case when b.window_start < excluded.window_start then 1 else b.used + 1 end,
           window_start = greatest(b.window_start, excluded.window_start)
         where b.window_start < excluded.window_start or b.used < 10
         returning used`,
        [owner],
      );
    if (!budget.length) return await finish("limited");
    attempted = true;
    if ((await sql("select 1 from sky_pauses where user_id=$1 and agent='grok'",[owner])).length) return await finish("disabled");
    const response = await fetch(config.url, {
      method:"POST",redirect:"error",signal:AbortSignal.timeout(TIMEOUT_MS),
      headers:{Authorization: `Bearer ${config.secret}`, "Content-Type":"application/json"},
      body:JSON.stringify({ memory_id:input.memoryId, project_id:project, review_token:reviewToken }),
    });
    return await finish(response.ok ? "sent" : response.status >= 500 || response.status===408 ? "uncertain" : "failed");
  } catch {
    const status = attempted ? "uncertain" : "failed";
    return finish(status).catch(()=>report(status));
  }
}
