import { sql } from "./db";
import { hasTag } from "./grok-handoff";

const TIMEOUT_MS = 4_000;
const REPO = "JacobSchmidt99/NEXUS-Relay";
const ID = /^[A-Za-z0-9_-]{8,80}$/;
const SKIP_TAGS = ["handoff-result", "handoff-start", "handoff-blocked", "handoff-completed"] as const;
const INBOX = {
  chatgpt: { pull: 1, wake: false },
  claude: { pull: 2, wake: true },
} as const;

type Recipient = keyof typeof INBOX;

export function shouldPostRelay(tags: string, source: string, recipient: Recipient): boolean {
  if (!hasTag(tags, "for-" + recipient)) return false;
  const author = source.trim().toLowerCase().replace(/-bot$/, "");
  if (author === recipient) return false;
  return !SKIP_TAGS.some((tag) => hasTag(tags, tag));
}

function relayToken(): string {
  return process.env.NEXUS_RELAY_GITHUB_TOKEN?.trim() ?? "";
}

async function record(memoryId: string, recipient: Recipient, status: string) {
  await sql(
    "update relay_handoff_dispatches set status=$1,updated_at=now() where memory_id=$2 and recipient=$3",
    [status, memoryId, recipient],
  );
  await sql(
    "update handoffs set relay_status=$1, updated_at=now() where request_id=$2 and recipient=$3",
    [status, memoryId, recipient],
  );
  return { status };
}

async function github(token: string, path: string, method: string, body: unknown) {
  return fetch("https://api.github.com" + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "User-Agent": "NEXUS-Relay",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify(body),
  });
}

export async function dispatchRelayHandoff(input: {
  memoryId: string;
  userId: string;
  tags: string;
  source: string;
}) {
  const owner = process.env.NEXUS_RELAY_OWNER_ID?.trim();
  if (!owner || input.userId !== owner || !ID.test(input.memoryId)) return;
  for (const recipient of Object.keys(INBOX) as Recipient[]) {
    if (!shouldPostRelay(input.tags, input.source, recipient)) continue;
    const claimed = await sql(
      `insert into relay_handoff_dispatches(memory_id,recipient,user_id,status)
       select id,$3,user_id,'pending' from active_memories
       where id=$1 and user_id=$2
       on conflict do nothing returning memory_id`,
      [input.memoryId, owner, recipient],
    );
    if (!claimed.length) continue;
    if ((await sql("select 1 from sky_pauses where user_id=$1 and agent=$2", [owner, recipient])).length) {
      await record(input.memoryId, recipient, "disabled");
      continue;
    }
    const token = relayToken();
    if (!token) {
      await record(input.memoryId, recipient, "skipped");
      continue;
    }
    const inbox = INBOX[recipient];
    let attempted = false;
    try {
      attempted = true;
      const comment = await github(token, `/repos/${REPO}/issues/${inbox.pull}/comments`, "POST", { body: input.memoryId });
      if (!comment.ok) {
        await record(input.memoryId, recipient, comment.status >= 500 || comment.status === 408 ? "uncertain" : "failed");
        continue;
      }
      if (inbox.wake) {
        const edited = await github(token, `/repos/${REPO}/pulls/${inbox.pull}`, "PATCH", { body: input.memoryId });
        if (!edited.ok) {
          await record(input.memoryId, recipient, "uncertain");
          continue;
        }
      }
      await record(input.memoryId, recipient, "sent");
    } catch {
      await record(input.memoryId, recipient, attempted ? "uncertain" : "failed").catch(() => undefined);
    }
  }
}
