import { randomBytes } from "node:crypto";
import { sql } from "./db";
import { dispatchGrokHandoff, hasTag, tagTokens } from "./grok-handoff";
import { markHandoffDone, trackSavedNote } from "./handoffs";
import { dispatchRelayHandoff } from "./relay-handoff";

export const MAX_NOTE = 24_000;
export const NOTE_TOO_LONG = "Note exceeds 24,000 characters. Split into linked parts. Nothing was saved.";
export function tooLong(text: string) { return Array.from(text.trim()).length > MAX_NOTE; }

export const MEMORY_KINDS = ["fact", "preference", "decision"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export type MemoryRecord = {
  id: string;
  body: string;
  kind: string;
  project: string;
  tags: string;
  source: string;
  created_at: string;
  updated_at: string;
};

export type ProposalRecord = {
  id: string;
  user_id?: string;
  body: string;
  kind: string;
  project: string;
  tags: string;
  source: string;
  status: string;
  created_at: string;
};

function newId(): string {
  return randomBytes(18).toString("base64url");
}

function clip(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export function cleanKind(value: string): MemoryKind {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";
}

function cleanTags(value: string): string {
  return clip(value, 160);
}

const NOTE_SELECT =
  "select id, body, kind, project, tags, source, created_at::text as created_at, updated_at::text as updated_at from active_memories";

export async function listNotes(userId: string): Promise<MemoryRecord[]> {
  return sql<MemoryRecord>(`${NOTE_SELECT} where user_id = $1 order by updated_at desc`, [userId]);
}

export async function listProposals(userId: string): Promise<ProposalRecord[]> {
  return sql<ProposalRecord>(
    "select id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where user_id = $1 order by created_at desc",
    [userId],
  );
}

export async function readAutoApprove(userId: string): Promise<boolean> {
  const rows = await sql<{ auto_approve: boolean }>("select auto_approve from users where id = $1", [userId]);
  return rows[0]?.auto_approve === true;
}

export async function setAutoApprove(userId: string, value: boolean): Promise<void> {
  await sql("update users set auto_approve = $1 where id = $2", [value, userId]);
}

export async function searchMemory(
  userId: string,
  query: string,
  project = "",
  source = "",
  limit = 8,
): Promise<MemoryRecord[]> {
  const cap = Math.max(1, Math.min(20, Math.floor(limit) || 8));
  const needle = clip(query, 200);
  const like = `%${needle.replace(/[%_]/g, "")}%`;
  return sql<MemoryRecord>(
    `${NOTE_SELECT}
     where user_id = $1
       and ($2 = '' or project = $2)
       and ($3 = '' or source = $3)
       and ($4 = '' or body ilike $5 or tags ilike $5 or project ilike $5)
     order by updated_at desc
     limit $6`,
    [userId, clip(project, 80), clip(source, 40), needle, like, cap],
  );
}

export async function projectContext(userId: string, project: string, limit = 8): Promise<{ project: string; facts: MemoryRecord[]; decisions: MemoryRecord[] }> {
  const name = clip(project, 80);
  const cap = Math.max(1, Math.min(20, Math.floor(limit) || 8));
  const facts = await sql<MemoryRecord>(
    `${NOTE_SELECT} where user_id = $1 and project = $2 and kind <> 'decision' order by updated_at desc limit $3`,
    [userId, name, cap],
  );
  const decisions = await sql<MemoryRecord>(
    `${NOTE_SELECT} where user_id = $1 and project = $2 and kind = 'decision' order by updated_at desc limit $3`,
    [userId, name, cap],
  );
  return { project: name, facts, decisions };
}

export async function recentDecisions(userId: string, project = "", limit = 8): Promise<MemoryRecord[]> {
  const cap = Math.max(1, Math.min(20, Math.floor(limit) || 8));
  return sql<MemoryRecord>(
    `${NOTE_SELECT} where user_id = $1 and kind = 'decision' and ($2 = '' or project = $2) order by updated_at desc limit $3`,
    [userId, clip(project, 80), cap],
  );
}

export async function insertMemoryNote(input: {
  id: string;
  userId: string;
  body: string;
  kind: string;
  project: string;
  tags: string;
  source: string;
  ignoreConflict?: boolean;
  onDelivery?: (value: Awaited<ReturnType<typeof dispatchGrokHandoff>>) => void;
}): Promise<boolean> {
  const rows = input.ignoreConflict
    ? await sql<{ id: string }>(
        "insert into memory_notes (id, user_id, body, kind, project, tags, source) values ($1, $2, $3, $4, $5, $6, $7) on conflict (id) do nothing returning id",
        [input.id, input.userId, input.body, input.kind, input.project, input.tags, input.source],
      )
    : await sql<{ id: string }>(
        "insert into memory_notes (id, user_id, body, kind, project, tags, source) values ($1, $2, $3, $4, $5, $6, $7) returning id",
        [input.id, input.userId, input.body, input.kind, input.project, input.tags, input.source],
      );
  if (!rows.length) return false;
  await trackSavedNote({ id: input.id, userId: input.userId, body: input.body, tags: input.tags });
  await dispatchRelayHandoff({
    memoryId: input.id,
    userId: input.userId,
    tags: input.tags,
    source: input.source,
  });
  const delivery = await dispatchGrokHandoff({
    body: input.body,
    memoryId: input.id,
    userId: input.userId,
    project: input.project,
    tags: input.tags,
    source: input.source,
  });
  input.onDelivery?.(delivery);
  return true;
}

export async function getMemory(userId: string, id: string): Promise<MemoryRecord | null> {
  const key = clip(id, 80);
  if (!key) return null;
  const rows = await sql<MemoryRecord>(`${NOTE_SELECT} where id = $1 and user_id = $2`, [key, userId]);
  return rows[0] ?? null;
}

export async function completeHandoff(userId: string, id: string): Promise<MemoryRecord | { error: string }> {
  const row = await getMemory(userId, id);
  if (!row) return { error: "Memory not found." };
  if (hasTag(row.tags, "handoff-completed")) return row;
  const tags = cleanTags([...tagTokens(row.tags), "handoff-completed"].join(", "));
  if (!hasTag(tags, "handoff-completed")) return { error: "Tags are too long to mark this handoff completed." };
  const updated = await sql<MemoryRecord>(
    `update memory_notes set tags = $1, updated_at = now() where id = $2 and user_id = $3 and trashed_at is null
     returning id, body, kind, project, tags, source, created_at::text as created_at, updated_at::text as updated_at`,
    [tags, row.id, userId],
  );
  if (updated[0]) await markHandoffDone(userId, row.id);
  return updated[0] ?? { error: "Memory not found." };
}

export async function promotePending(userId?: string): Promise<void> {
  const pending = await sql<ProposalRecord>(
    userId
      ? "select id, user_id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where status = 'pending' and user_id = $1"
      : "select id, user_id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where status = 'pending'",
    userId ? [userId] : [],
  );
  for (const row of pending as Array<ProposalRecord & { user_id: string }>) {
    await insertMemoryNote({
      id: row.id,
      userId: row.user_id,
      body: row.body,
      kind: row.kind,
      project: row.project,
      tags: row.tags,
      source: row.source,
      ignoreConflict: true,
    });
    await sql("update memory_proposals set status = 'saved' where id = $1 and status = 'pending'", [row.id]);
  }
}

export async function saveMemory(
  userId: string,
  input: { content: string; kind?: string; project?: string; tags?: string; source?: string },
): Promise<{ status: "saved"; id: string; handoff?: Awaited<ReturnType<typeof dispatchGrokHandoff>> } | { error: string }> {
  const body = input.content.trim();
  if (!body) return { error: "Write a memory first." };
  if (tooLong(body)) return { error: NOTE_TOO_LONG };
  const id = newId();
  let handoff: Awaited<ReturnType<typeof dispatchGrokHandoff>>;
  await insertMemoryNote({
    onDelivery: value => { handoff = value; },
    id,
    userId,
    body,
    kind: cleanKind(input.kind ?? "fact"),
    project: clip(input.project ?? "", 80),
    tags: cleanTags(input.tags ?? ""),
    source: clip(input.source ?? "manual", 40) || "manual",
  });
  return { status: "saved", id, ...(handoff ? { handoff } : {}) };
}

export async function updateNote(
  userId: string,
  id: string,
  input: { content: string; kind?: string; project?: string; tags?: string },
): Promise<boolean> {
  const body = input.content.trim();
  if (!body || tooLong(body)) return false;
  const rows = await sql<{ id: string }>(
    "update memory_notes set body = $1, kind = $2, project = $3, tags = $4, updated_at = now() where id = $5 and user_id = $6 and trashed_at is null returning id",
    [body, cleanKind(input.kind ?? "fact"), clip(input.project ?? "", 80), cleanTags(input.tags ?? ""), id, userId],
  );
  return rows.length > 0;
}

export async function updateProposal(
  userId: string,
  id: string,
  input: { content: string; kind?: string; project?: string; tags?: string },
): Promise<boolean> {
  const body = input.content.trim();
  if (!body || tooLong(body)) return false;
  const rows = await sql<{ id: string }>(
    "update memory_proposals set body = $1, kind = $2, project = $3, tags = $4 where id = $5 and user_id = $6 and status = 'pending' returning id",
    [body, cleanKind(input.kind ?? "fact"), clip(input.project ?? "", 80), cleanTags(input.tags ?? ""), id, userId],
  );
  return rows.length > 0;
}

export async function decideProposal(
  userId: string,
  proposalId: string,
  decision: "approved" | "rejected",
): Promise<{ ok: true } | { error: string }> {
  const rows = await sql<ProposalRecord>(
    "select id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where id = $1 and user_id = $2",
    [proposalId, userId],
  );
  const row = rows[0];
  if (!row) return { error: "Proposal not found." };
  if (row.status !== "pending") return { error: "That proposal is already decided." };
  const claimed = await sql("update memory_proposals set status = $1 where id = $2 and user_id = $3 and status='pending' returning id", [decision, proposalId, userId]);
  if (!claimed.length) return { error: "That proposal is already decided." };
  if (decision === "approved") {
    await insertMemoryNote({
      id: newId(),
      userId,
      body: row.body,
      kind: row.kind,
      project: row.project,
      tags: row.tags,
      source: row.source,
    });
  }
  return { ok: true };
}

export async function deleteNote(userId: string, noteId: string): Promise<boolean> {
  const rows = await sql<{ id: string }>(`with saved as (
      update memory_notes set trashed_at=now() where id=$1 and user_id=$2 and trashed_at is null returning id)
    insert into sky_audit(actor,memory_id,action) select $2,id,'trash' from saved returning memory_id as id`, [noteId, userId]);
  return rows.length > 0;
}

export function compactMemory(row: MemoryRecord): { id: string; kind: string; project: string; source: string; tags: string; text: string } {
  return { id: row.id, kind: row.kind, project: row.project, source: row.source, tags: row.tags, text: row.body };
}

export function previewMemory(row: MemoryRecord) {
  const full = compactMemory(row);
  const chars = Array.from(full.text);
  if (chars.length <= 1200) return full;
  return { ...full, text: chars.slice(0,1200).join(""), preview: true,
    characters: chars.length, read_full: "get_memory", memory_id: row.id, search_full: "id:" + row.id };
}
