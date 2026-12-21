import { randomBytes } from "node:crypto";
import { sql } from "./db";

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
  "select id, body, kind, project, tags, source, created_at::text as created_at, updated_at::text as updated_at from memory_notes";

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

export async function promotePending(userId?: string): Promise<void> {
  const pending = await sql<ProposalRecord>(
    userId
      ? "select id, user_id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where status = 'pending' and user_id = $1"
      : "select id, user_id, body, kind, project, tags, source, status, created_at::text as created_at from memory_proposals where status = 'pending'",
    userId ? [userId] : [],
  );
  for (const row of pending as Array<ProposalRecord & { user_id: string }>) {
    await sql(
      "insert into memory_notes (id, user_id, body, kind, project, tags, source) values ($1, $2, $3, $4, $5, $6, $7) on conflict (id) do nothing",
      [row.id, row.user_id, row.body, row.kind, row.project, row.tags, row.source],
    );
    await sql("update memory_proposals set status = 'saved' where id = $1 and status = 'pending'", [row.id]);
  }
}

export async function saveMemory(
  userId: string,
  input: { content: string; kind?: string; project?: string; tags?: string; source?: string },
): Promise<{ status: "saved"; id: string } | { error: string }> {
  const body = clip(input.content, 4_000);
  if (!body) return { error: "Write a memory first." };
  const id = newId();
  await sql(
    "insert into memory_notes (id, user_id, body, kind, project, tags, source) values ($1, $2, $3, $4, $5, $6, $7)",
    [id, userId, body, cleanKind(input.kind ?? "fact"), clip(input.project ?? "", 80), cleanTags(input.tags ?? ""), clip(input.source ?? "manual", 40) || "manual"],
  );
  return { status: "saved", id };
}

export async function updateNote(
  userId: string,
  id: string,
  input: { content: string; kind?: string; project?: string; tags?: string },
): Promise<boolean> {
  const body = clip(input.content, 4_000);
  if (!body) return false;
  const rows = await sql<{ id: string }>(
    "update memory_notes set body = $1, kind = $2, project = $3, tags = $4, updated_at = now() where id = $5 and user_id = $6 returning id",
    [body, cleanKind(input.kind ?? "fact"), clip(input.project ?? "", 80), cleanTags(input.tags ?? ""), id, userId],
  );
  return rows.length > 0;
}

export async function updateProposal(
  userId: string,
  id: string,
  input: { content: string; kind?: string; project?: string; tags?: string },
): Promise<boolean> {
  const body = clip(input.content, 4_000);
  if (!body) return false;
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
  await sql("update memory_proposals set status = $1 where id = $2 and user_id = $3", [decision, proposalId, userId]);
  if (decision === "approved") {
    await sql(
      "insert into memory_notes (id, user_id, body, kind, project, tags, source) values ($1, $2, $3, $4, $5, $6, $7)",
      [newId(), userId, row.body, row.kind, row.project, row.tags, row.source],
    );
  }
  return { ok: true };
}

export async function deleteNote(userId: string, noteId: string): Promise<boolean> {
  const rows = await sql<{ id: string }>("delete from memory_notes where id = $1 and user_id = $2 returning id", [noteId, userId]);
  return rows.length > 0;
}

export function compactMemory(row: MemoryRecord): { id: string; kind: string; project: string; source: string; tags: string; text: string } {
  return { id: row.id, kind: row.kind, project: row.project, source: row.source, tags: row.tags, text: row.body };
}
