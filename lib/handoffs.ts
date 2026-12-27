import { sql } from "./db";
import { hasTag } from "./grok-handoff";

export const HANDOFF_STATES = ["sent", "started", "done", "blocked"] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];
export const HANDOFF_RECIPIENTS = ["claude", "chatgpt", "grok", "codex"] as const;
export type HandoffRecipient = (typeof HANDOFF_RECIPIENTS)[number];

export type HandoffRecord = {
  request_id: string;
  recipient: string;
  preview: string;
  state: string;
  sent_at: string;
  started_at: string | null;
  done_at: string | null;
  blocked_at: string | null;
};

const LINK = /(?:^|[^A-Za-z0-9_])id:([A-Za-z0-9_-]{8,80})/g;
const JOB = /\bNX1-[A-Za-z0-9-]{8,48}-(?:claude|chatgpt|grok|codex)\s+(START|DONE|BLOCKED)\b/;

export function handoffRecipients(tags: string): HandoffRecipient[] {
  return HANDOFF_RECIPIENTS.filter((name) => hasTag(tags, "for-" + name));
}

export function linkedIds(body: string): string[] {
  return [...new Set([...body.matchAll(LINK)].map((match) => match[1]))];
}

function skipRequest(tags: string): boolean {
  return hasTag(tags, "handoff-result") || hasTag(tags, "handoff-start") || hasTag(tags, "handoff-completed");
}

export async function trackSavedNote(input: {
  id: string;
  userId: string;
  body: string;
  tags: string;
}): Promise<void> {
  const job = JOB.exec(input.body)?.[1];
  if (hasTag(input.tags, "handoff-start") || job === "START") {
    await markLinked(input.userId, input.body, "started");
    return;
  }
  if (hasTag(input.tags, "handoff-blocked") || job === "BLOCKED") {
    await markLinked(input.userId, input.body, "blocked");
    return;
  }
  if (hasTag(input.tags, "handoff-result") || job === "DONE") {
    await markLinked(input.userId, input.body, "done");
    return;
  }
  if (skipRequest(input.tags)) return;
  const preview = input.body.trim().split(/\n/)[0].slice(0, 190);
  for (const recipient of handoffRecipients(input.tags)) {
    await sql(
      `insert into handoffs(request_id,user_id,recipient,preview,state)
       values($1,$2,$3,$4,'sent') on conflict do nothing`,
      [input.id, input.userId, recipient, preview],
    );
  }
}

async function markLinked(userId: string, body: string, state: "started" | "done" | "blocked"): Promise<void> {
  const ids = linkedIds(body);
  if (!ids.length) return;
  const stamp = state === "started" ? "started_at" : state === "blocked" ? "blocked_at" : "done_at";
  await sql(
    `update handoffs set state=$1, ${stamp}=coalesce(${stamp}, now()), updated_at=now()
     where user_id=$2 and request_id = any($3::text[])
       and state not in ('done','blocked')`,
    [state, userId, ids],
  );
}

export async function markHandoffDone(userId: string, requestId: string): Promise<void> {
  await sql(
    `update handoffs set state='done', done_at=coalesce(done_at, now()), updated_at=now()
     where user_id=$1 and request_id=$2 and state not in ('done','blocked')`,
    [userId, requestId],
  );
}

export async function listHandoffs(userId: string): Promise<HandoffRecord[]> {
  return sql<HandoffRecord>(
    `select request_id, recipient, preview, state,
            sent_at::text as sent_at, started_at::text as started_at,
            done_at::text as done_at, blocked_at::text as blocked_at
     from handoffs where user_id=$1
     order by updated_at desc limit 100`,
    [userId],
  );
}

export function isHandoffState(value: string): value is HandoffState {
  return (HANDOFF_STATES as readonly string[]).includes(value);
}
