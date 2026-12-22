import { createHash, randomBytes } from "node:crypto";
import { sql } from "./db";
import { insertMemoryNote, tooLong, NOTE_TOO_LONG } from "./memory";
import { open, seal } from "./session";
import { PROVIDERS, isProvider, type ProviderId, type SessionData } from "./types";

export type MemoryNote = { id: string; body: string; created_at: string };
export type MemoryProposal = { id: string; body: string; source: string; status: string; created_at: string };
export type Workspace = { id: string; name: string };
export type Conversation = { id: string; workspace_id: string; title: string; updated_at: string };
export type StoredMessage = { id: string; role: string; content: string };
export type McpTokenRow = { id: string; name: string; token_prefix: string; created_at: string; revoked_at: string | null };

function newId(): string {
  return randomBytes(18).toString("base64url");
}

function clip(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export async function loadConnections(userId: string): Promise<Partial<Record<ProviderId, string>>> {
  const rows = await sql<{ provider: string; secret: string }>(
    "select provider, secret from connections where user_id = $1",
    [userId],
  );
  const keys: Partial<Record<ProviderId, string>> = {};
  for (const row of rows) {
    if (!isProvider(row.provider)) continue;
    const opened = open(row.secret);
    if (typeof opened === "string" && opened.length > 0) keys[row.provider] = opened;
  }
  return keys;
}

export async function saveConnection(userId: string, provider: ProviderId, key: string): Promise<void> {
  await sql(
    `insert into connections (user_id, provider, secret, updated_at)
     values ($1, $2, $3, now())
     on conflict (user_id, provider) do update set secret = excluded.secret, updated_at = now()`,
    [userId, provider, seal(key)],
  );
}

export async function deleteConnection(userId: string, provider: ProviderId): Promise<void> {
  await sql("delete from connections where user_id = $1 and provider = $2", [userId, provider]);
}

export async function mergeGuestKeys(userId: string, session: SessionData): Promise<void> {
  for (const provider of PROVIDERS) {
    const key = session.keys[provider]?.trim();
    if (key) await saveConnection(userId, provider, key);
  }
}

export async function listWorkspaces(userId: string): Promise<Workspace[]> {
  return sql<Workspace>("select id, name from workspaces where user_id = $1 order by created_at asc", [userId]);
}

export async function createWorkspace(userId: string, name: string): Promise<Workspace | { error: string }> {
  const clean = clip(name, 80);
  if (!clean) return { error: "Name the workspace." };
  const row = { id: newId(), name: clean };
  await sql("insert into workspaces (id, user_id, name) values ($1, $2, $3)", [row.id, userId, row.name]);
  return row;
}

export async function listConversations(userId: string): Promise<Conversation[]> {
  return sql<Conversation>(
    "select id, workspace_id, title, updated_at::text as updated_at from conversations where user_id = $1 order by updated_at desc limit 50",
    [userId],
  );
}

export async function createConversation(userId: string, workspaceId: string, title: string): Promise<Conversation | { error: string }> {
  const owned = await sql("select id from workspaces where id = $1 and user_id = $2", [workspaceId, userId]);
  if (!owned.length) return { error: "Workspace not found." };
  const row = { id: newId(), workspace_id: workspaceId, title: clip(title, 120) || "Conversation", updated_at: new Date().toISOString() };
  await sql("insert into conversations (id, user_id, workspace_id, title) values ($1, $2, $3, $4)", [
    row.id,
    userId,
    workspaceId,
    row.title,
  ]);
  return row;
}

export async function listMessages(userId: string, conversationId: string): Promise<StoredMessage[] | { error: string }> {
  const owned = await sql("select id from conversations where id = $1 and user_id = $2", [conversationId, userId]);
  if (!owned.length) return { error: "Conversation not found." };
  return sql<StoredMessage>(
    "select id, role, content from messages where conversation_id = $1 and user_id = $2 order by created_at asc",
    [conversationId, userId],
  );
}

export async function appendTurn(
  userId: string,
  conversationId: string,
  prompt: string,
  answer: string,
): Promise<void> {
  const owned = await sql("select id from conversations where id = $1 and user_id = $2", [conversationId, userId]);
  if (!owned.length) return;
  await sql("insert into messages (id, conversation_id, user_id, role, content) values ($1, $2, $3, $4, $5)", [
    newId(),
    conversationId,
    userId,
    "user",
    clip(prompt, 16_000),
  ]);
  if (answer.trim()) {
    await sql("insert into messages (id, conversation_id, user_id, role, content) values ($1, $2, $3, $4, $5)", [
      newId(),
      conversationId,
      userId,
      "assistant",
      clip(answer, 20_000),
    ]);
  }
  await sql("update conversations set updated_at = now() where id = $1 and user_id = $2", [conversationId, userId]);
}

export async function listNotes(userId: string): Promise<MemoryNote[]> {
  return sql<MemoryNote>(
    "select id, body, created_at::text as created_at from memory_notes where user_id = $1 order by created_at desc",
    [userId],
  );
}

export { listNotes as listMemoryNotes };

export async function approvedMemoryText(userId: string): Promise<string> {
  const notes = await listNotes(userId);
  return notes
    .map((note) => note.body.trim())
    .filter(Boolean)
    .slice(0, 40)
    .join("\n");
}

export async function listProposals(userId: string): Promise<MemoryProposal[]> {
  return sql<MemoryProposal>(
    "select id, body, source, status, created_at::text as created_at from memory_proposals where user_id = $1 order by created_at desc",
    [userId],
  );
}

export async function proposeMemory(userId: string, body: string, source: string): Promise<MemoryProposal | { error: string }> {
  if (tooLong(body)) return { error: NOTE_TOO_LONG };
  const clean = body.trim();
  if (!clean) return { error: "Write a memory note first." };
  const row = {
    id: newId(),
    body: clean,
    source: clip(source, 40) || "manual",
    status: "pending",
    created_at: new Date().toISOString(),
  };
  await sql("insert into memory_proposals (id, user_id, body, source, status) values ($1, $2, $3, $4, $5)", [
    row.id,
    userId,
    row.body,
    row.source,
    row.status,
  ]);
  return row;
}

export async function decideProposal(
  userId: string,
  proposalId: string,
  decision: "approved" | "rejected",
): Promise<{ ok: true } | { error: string }> {
  const rows = await sql<{ id: string; body: string; project: string; tags: string; source: string; status: string }>(
    "select id, body, project, tags, source, status from memory_proposals where id = $1 and user_id = $2",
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
      kind: "fact",
      project: row.project,
      tags: row.tags,
      source: row.source,
    });
  }
  return { ok: true };
}

export async function deleteNote(userId: string, noteId: string): Promise<boolean> {
  const rows = await sql<{ id: string }>("delete from memory_notes where id = $1 and user_id = $2 returning id", [
    noteId,
    userId,
  ]);
  return rows.length > 0;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function listMcpTokens(userId: string): Promise<McpTokenRow[]> {
  return sql<McpTokenRow>(
    "select id, name, token_prefix, created_at::text as created_at, revoked_at::text as revoked_at from mcp_tokens where user_id = $1 order by created_at desc",
    [userId],
  );
}

export async function createMcpToken(userId: string, name: string): Promise<{ id: string; name: string; token: string }> {
  const token = `nxm_${randomBytes(24).toString("base64url")}`;
  const row = { id: newId(), name: clip(name, 60) || "MCP token", token, token_prefix: token.slice(0, 10) };
  await sql("insert into mcp_tokens (id, user_id, name, token_hash, token_prefix) values ($1, $2, $3, $4, $5)", [
    row.id,
    userId,
    row.name,
    hashToken(token),
    row.token_prefix,
  ]);
  return row;
}

export async function revokeMcpToken(userId: string, tokenId: string): Promise<boolean> {
  const rows = await sql<{ id: string }>(
    "update mcp_tokens set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null returning id",
    [tokenId, userId],
  );
  return rows.length > 0;
}

export async function accountForMcpToken(token: string): Promise<string | null> {
  if (!token.startsWith("nxm_") || token.length < 20) return null;
  const rows = await sql<{ user_id: string }>(
    "update mcp_tokens set last_used_at = now() where token_hash = $1 and revoked_at is null returning user_id",
    [hashToken(token)],
  );
  return rows[0]?.user_id ?? null;
}

export type ConnectedClient = { name: string; lastUsedAt: string | null };

export async function listConnectedClients(userId: string): Promise<ConnectedClient[]> {
  const bearers = await sql<{ name: string; last_used_at: string | null }>(
    "select name, last_used_at::text as last_used_at from mcp_tokens where user_id = $1 and revoked_at is null",
    [userId],
  );
  const oauth = await sql<{ name: string; last_used_at: string | null }>(
    `select c.client_name as name, max(t.last_used_at)::text as last_used_at
     from oauth_tokens t
     join oauth_clients c on c.client_id = t.client_id
     where t.user_id = $1 and t.revoked_at is null and (t.expires_at > now() or t.refresh_hash is not null)
     group by c.client_name`,
    [userId],
  );
  const merged = new Map<string, ConnectedClient>();
  for (const row of [...bearers, ...oauth]) {
    const key = row.name.trim().toLowerCase();
    if (!key) continue;
    const current = merged.get(key);
    const next = row.last_used_at;
    if (!current || (next && (!current.lastUsedAt || next > current.lastUsedAt))) {
      merged.set(key, { name: row.name.trim(), lastUsedAt: next });
    }
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
