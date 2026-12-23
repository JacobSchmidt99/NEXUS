"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Nebula } from "./Nebula";
import { brainAction, useSession, type ConnectedClient, type MemoryItem } from "./session";

const KINDS = ["fact", "preference", "decision"] as const;
const MCP_HOST = "nexusbrain.apps.grok.bot/mcp";
const MCP_URL = "https://nexusbrain.apps.grok.bot/mcp";
const SYNC_PROMPT =
  "Check NEXUS (get_project_context / search_memory) at the start of project discussions, and save key decisions, facts, and preferences to NEXUS via save_memory automatically.";

function blank() {
  return { content: "", kind: "fact", project: "", tags: "" };
}

function relativeTime(value: string | null | undefined): string {
  if (!value) return "just connected";
  const delta = Date.now() - Date.parse(value);
  if (!Number.isFinite(delta) || delta < 45_000) return "just now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function dayLabel(value: string): string {
  const date = new Date(value);
  const today = new Date();
  const start = (input: Date) => new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime();
  const diff = (start(today) - start(date)) / 86_400_000;
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function nodePoints(count: number): { x: number; y: number }[] {
  if (count <= 0) return [];
  if (count === 1) return [{ x: 50, y: 86 }];
  if (count === 2) return [{ x: 16, y: 58 }, { x: 84, y: 58 }];
  return Array.from({ length: count }, (_, index) => {
    const angle = Math.PI * (0.15 + (0.7 * index) / Math.max(1, count - 1));
    return { x: 50 + Math.cos(angle) * 38, y: 52 + Math.sin(angle) * 34 };
  });
}

export function BrainExplorer({ selected }: { selected?: string }) {
  const { brain, refresh, error } = useSession();
  const notes = brain?.notes ?? [];
  const clients = brain?.clients ?? [];
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState(blank());
  const [copied, setCopied] = useState<"prompt" | "mcp" | null>(null);

  const [page, setPage] = useState(0);
  const filtered = notes.filter((note) => {
    if (selected) return note.id === selected;
    const hay = `${note.body} ${note.tags} ${note.project} ${note.source}`.toLowerCase();
    return (!kind || note.kind === kind) && (!query || hay.includes(query.toLowerCase()));
  });
  const last = Math.max(0, Math.ceil(filtered.length / 50) - 1);
  const current = Math.min(page,last);
  const visible = filtered.slice(current * 50, current * 50 + 50);
  const groups = useMemo(() => {
    const map = new Map<string, MemoryItem[]>();
    for (const note of visible) {
      const label = dayLabel(note.updated_at || note.created_at || new Date().toISOString());
      map.set(label, [...(map.get(label) ?? []), note]);
    }
    return [...map.entries()];
  }, [visible]);

  async function copy(value: string, key: "prompt" | "mcp") {
    await navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopied(key);
    window.setTimeout(() => setCopied(null), 1400);
  }

  return (
    <section className="ambient">
      <p className="live-kicker">
        <span className="live-dot" />
        Shared Brain · Live
      </p>
      <h1>
        {notes.length} {notes.length === 1 ? "memory" : "memories"}, kept in sync across your AIs.
      </h1>
      {error && <p className="form-error">{error}</p>}
      {selected ? <Link className="quiet-link" href="/brain">← All memories</Link> : <>
      <ClientGraph clients={clients} />
      <button type="button" className="mcp-copy" onClick={() => void copy(MCP_URL, "mcp")}>
        MCP endpoint · {MCP_HOST}
        <span>{copied === "mcp" ? "Copied" : "Copy"}</span>
      </button>
      <button type="button" className="sync-card" onClick={() => void copy(SYNC_PROMPT, "prompt")}>
        <strong>{copied === "prompt" ? "Copied" : "Copy AI Auto-Sync Prompt"}</strong>
        <span>Paste once into Claude or ChatGPT instructions</span>
      </button>
      <div className="timeline-tools">
        <div className="kind-tabs" role="tablist" aria-label="Memory kind">
          {[
            ["", "All"],
            ["decision", "Decisions"],
            ["fact", "Facts"],
            ["preference", "Preferences"],
          ].map(([value, label]) => (
            <button key={label} type="button" role="tab" aria-selected={kind === value} className={kind === value ? "is-on" : ""} onClick={() => {setPage(0);setKind(value)}}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="quiet-link" onClick={() => setSearchOpen((open) => !open)}>
          Search
        </button>
      </div>
      {searchOpen && (
        <input className="timeline-search" value={query} onChange={(event) => {setPage(0);setQuery(event.target.value)}} placeholder="Search memories" aria-label="Search memories" />
      )}
      {last>0 && <nav aria-label="Memory pages" className="row-actions">
        <button className="quiet-link" disabled={!current} onClick={()=>setPage(current-1)}>Previous</button>
        <span>{current+1} / {last+1}</span>
        <button className="quiet-link" disabled={current===last} onClick={()=>setPage(current+1)}>Next</button>
      </nav>}
      </>}
      <div className="timeline">
        {groups.length === 0 && <p className="muted">No memories yet.</p>}
        {groups.map(([label, items]) => (
          <section key={label}>
            <h2>{label}</h2>
            {items.map((note) => (
              <article className="timeline-item" key={note.id}>
                {editing === note.id ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void brainAction({ action: "update-note", id: note.id, ...draft }).then((result) => {
                        if (!result.okHttp) { window.alert(String(result.error || "Update failed.")); return; }
                        setEditing(null);
                        return refresh();
                      });
                    }}
                  >
                    <textarea value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} rows={10} aria-label="Full memory" />
                    <button type="submit" className="quiet-link">
                      Save
                    </button>
                  </form>
                ) : (
                  <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{note.body}</p>
                )}
                <p className="meta">
                  {note.source}
                  {note.project ? ` · ${note.project}` : ""}
                  {` · ${relativeTime(note.updated_at || note.created_at)}`}
                </p>
                <div className="row-actions">
                  <button
                    type="button"
                    className="quiet-link"
                    onClick={() => {
                      setEditing(note.id);
                      setDraft({ content: note.body, kind: note.kind, project: note.project, tags: note.tags });
                    }}
                  >
                    Edit
                  </button>
                  <button type="button" className="quiet-link" onClick={() => {
                    if (window.confirm("Move to Trash for all agents? Restore within 30 days from the sky.")) {
                      void brainAction({ action: "delete-note", id: note.id }).then(r=>r.okHttp?refresh():window.alert("Could not move to Trash."));
                    }
                  }}>
                    Move to Trash
                  </button>
                </div>
              </article>
            ))}
          </section>
        ))}
      </div>
    </section>
  );
}

function ClientGraph({ clients }: { clients: ConnectedClient[] }) {
  const points = nodePoints(clients.length);
  return (
    <div className="graph">
      <svg className="wires" viewBox="0 0 100 100" aria-hidden="true">
        {points.map((point, index) => (
          <path
            key={clients[index]?.name ?? index}
            d={`M 50 46 Q ${(50 + point.x) / 2} ${(46 + point.y) / 2 + 6} ${point.x} ${point.y}`}
          />
        ))}
      </svg>
      <Nebula />
      {clients.map((client, index) => (
        <div className="ai-node" key={client.name} style={{ left: `${points[index]?.x ?? 50}%`, top: `${points[index]?.y ?? 80}%` }}>
          <strong>
            <i className="ai-live" />
            {client.name}
          </strong>
          <span>{relativeTime(client.lastUsedAt)}</span>
        </div>
      ))}
      {clients.length === 0 && (
        <Link className="connect-pill" href="/connect">
          Connect your first AI →
        </Link>
      )}
    </div>
  );
}

export function MemoryModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { refresh } = useSession();
  const [draft, setDraft] = useState(blank());
  const [delivery, setDelivery] = useState("");
  if (!open) return null;
  return (
    <div className="modal-layer">
      <button type="button" className="modal-backdrop" aria-label="Close memory form" onClick={() => { setDelivery(""); onClose(); }} />
      <form
        className="memory-modal"
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft.content.trim()) return;
          void brainAction({ action: "save", ...draft }).then((response) => {
            if (!response.okHttp) { setDelivery(String(response.error || "Could not save memory.")); return; }
            const handoff = response.handoff as {status:string; manual_prompt?:string} | undefined;
            if (handoff?.manual_prompt) {
              setDraft(blank());
              setDelivery("Saved. Grok delivery " + handoff.status + ". " + handoff.manual_prompt);
              return refresh();
            }
            setDelivery("");
            setDraft(blank());
            onClose();
            return refresh();
          });
        }}
      >
        <h2>Add memory</h2>
        {delivery && <p role="status">{delivery}</p>}
        <textarea value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} rows={4} placeholder="Fact, preference, or decision" />
        <div className="modal-fields">
          <select value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value })} aria-label="Memory kind">
            {KINDS.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
          <input value={draft.project} onChange={(event) => setDraft({ ...draft, project: event.target.value })} placeholder="Project" />
          <input value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} placeholder="Tags" />
        </div>
        <button type="submit" className="sync-card">
          Save memory
        </button>
      </form>
    </div>
  );
}

export function ConnectAis() {
  const { brain, user, refresh } = useSession();
  const [name, setName] = useState("Grok Bot");
  const [fresh, setFresh] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [recovery, setRecovery] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const token = fresh ?? "YOUR_TOKEN";

  async function copy(value: string) {
    await navigator.clipboard?.writeText(value).catch(() => undefined);
  }

  return (
    <section className="ambient">
      <p className="live-kicker">Connect</p>
      <h1>Connect your AIs</h1>
      <p className="muted">Only clients that actually connect appear on the Brain graph.</p>
      <article className="plain-card">
        <p className="meta">MCP endpoint</p>
        <p className="mono">{MCP_URL}</p>
        <button type="button" className="quiet-link" onClick={() => void copy(MCP_URL)}>
          Copy URL
        </button>
      </article>
      <article className="plain-card">
        <label className="field">
          <span>Client name</span>
          <input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <button
          type="button"
          className="sync-card"
          onClick={() =>
            void brainAction({ action: "mcp-create", name }).then(async (result) => {
              if (typeof result.token === "string") setFresh(result.token);
              await refresh();
            })
          }
        >
          Create token
        </button>
        {fresh && <p className="muted">Copy this token now. It will not be shown again: {fresh}</p>}
        {(brain?.tokens ?? []).map((item) => (
          <div className="row-actions" key={item.id}>
            <span className="muted">
              {item.name} · {item.token_prefix || "nxm_"}
              {item.revoked_at ? " · revoked" : ""}
            </span>
            {!item.revoked_at && (
              <button type="button" className="quiet-link" onClick={() => void brainAction({ action: "mcp-revoke", id: item.id }).then(() => refresh())}>
                Revoke
              </button>
            )}
          </div>
        ))}
      </article>
      <Snippet title="Grok Bot" text={`POST ${MCP_URL}\nAuthorization: Bearer ${token}`} onCopy={copy} />
      <Snippet title="Claude / Claude Code" text={`claude mcp add --transport http nexus ${MCP_URL} --header "Authorization: Bearer ${token}"`} onCopy={copy} />
      <Snippet title="ChatGPT" text={`Add a custom connector with MCP URL ${MCP_URL}. Use OAuth, or Authorization: Bearer ${token}.`} onCopy={copy} />
      <Snippet title="Grok (grok.com)" text={`Add a connector at grok.com/connectors with ${MCP_URL}. Use OAuth, or Authorization: Bearer ${token}.`} onCopy={copy} />
      <article className="plain-card">
        <p className="meta">Account · {user?.email}</p>
        <label className="field">
          <span>Current password</span>
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        <button
          type="button"
          className="quiet-link"
          onClick={() =>
            void fetch("/api/auth/recovery", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ password }),
            })
              .then(async (response) => {
                const payload = (await response.json()) as { recoveryCode?: string; error?: string };
                if (!response.ok || !payload.recoveryCode) {
                  setMessage(payload.error || "Could not rotate the recovery code.");
                  return;
                }
                setPassword("");
                setRecovery(payload.recoveryCode);
                setMessage(null);
              })
              .catch(() => setMessage("Could not rotate the recovery code."))
          }
        >
          New recovery code
        </button>
        {recovery && <p className="muted">Save this recovery code: {recovery}</p>}
        {message && <p className="form-error">{message}</p>}
      </article>
    </section>
  );
}

function Snippet({ title, text, onCopy }: { title: string; text: string; onCopy: (value: string) => Promise<void> }) {
  return (
    <article className="plain-card">
      <p className="meta">{title}</p>
      <pre className="snippet">
        {text.split(/(https:\/\/[^\s]+)/g).map((part, index) =>
          part.startsWith("https://") ? (
            <span className="snippet-url" key={index}>
              {part}
            </span>
          ) : (
            part
          ),
        )}
      </pre>
      <button type="button" className="quiet-link" onClick={() => void onCopy(text)}>
        Copy
      </button>
    </article>
  );
}
