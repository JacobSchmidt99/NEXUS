import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";

const providers = ["claude", "codex"];
const roles = ["owner", "grok", ...providers];
const fail = (message) => {
  throw new RangeError(message);
};
const field = (a, k, max = 100) => {
  const v = a?.[k];
  if (typeof v !== "string" || !v.trim() || v.length > max)
    fail("Invalid " + k);
  return v.trim();
};
const specs = {
  create_task: [
    "Propose work. If manual_prompt is returned, show the notice and prompt to the user. Never resubmit automatically.",
    "key project agent prompt",
  ],
  dispatch_task: ["Queue one draft after explicit owner approval.", "id"],
  get_task_status: ["Read task and result.", "id"],
  list_tasks: ["Latest 50 jobs.", ""],
  cancel_task: ["Cancel locally. Remote runs may continue.", "id"],
  pause_dispatcher: ["Block new starts. Use on or off.", "mode"],
  get_agent_status: ["Configuration, pause and counts, not billing.", ""],
  confirm_stopped: [
    "Release only after confirming the remote run stopped.",
    "id run",
  ],
  submit_result: [
    "Report completed or failed for your assigned run.",
    "id run status result",
  ],
  claim_task: ["Claim oldest queued Codex job.", ""],
};
function names(role) {
  if (role === "owner")
    return Object.keys(specs).filter(
      (n) => !["claim_task", "submit_result"].includes(n),
    );
  if (role === "grok") return ["create_task"];
  return [
    "create_task",
    "get_task_status",
    "submit_result",
    ...(role === "codex" ? ["claim_task"] : []),
  ];
}
function describe(name) {
  const [description, keys] = specs[name];
  const required = keys ? keys.split(" ") : [];
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      required,
      additionalProperties: false,
      properties: Object.fromEntries(
        required.map((k) => [
          k,
          { type: "string", ...(k === "agent" ? { enum: providers } : {}) },
        ]),
      ),
    },
  };
}

export function dispatcher(env, send = fetch, now = Date.now) {
  const keys = new Map();
  for (const role of roles) {
    const key = env["DISPATCH_" + role.toUpperCase()];
    if (!key && role !== "owner") continue;
    if (!key || key.length < 32 || keys.has(key))
      fail("Require distinct long credentials: " + role);
    keys.set(key, role);
  }
  const live = env.DISPATCH_LIVE === "yes";
  const targets = {};
  for (const p of ["claude"]) {
    const url = env[p.toUpperCase() + "_URL"],
      token = env[p.toUpperCase() + "_TOKEN"];
    if (!url || !token) continue;
    const u = new URL(url);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      (p === "claude" &&
        (u.origin !== "https://api.anthropic.com" ||
          !u.pathname.endsWith("/fire")))
    )
      fail("Invalid routine URL");
    targets[p] = { url, token };
  }
  const db = new DatabaseSync(
    env.DISPATCH_DB || join(homedir(), ".nexus-dispatch.sqlite"),
  );
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY, paused INTEGER);
    INSERT OR IGNORE INTO control VALUES(1,0);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, request_key TEXT UNIQUE,
      project TEXT,agent TEXT,prompt TEXT,state TEXT,created INTEGER,
      run TEXT,deadline INTEGER,attempts INTEGER DEFAULT 0,due INTEGER DEFAULT 0,result TEXT);`);
  const columns = db.prepare("PRAGMA table_info(jobs)").all();
  for (const key of ["proposer", "session_id", "session_url"]) {
    if (!columns.some((c) => c.name === key))
      db.exec("ALTER TABLE jobs ADD COLUMN " + key + " TEXT");
  }
  db.exec(
    "UPDATE jobs SET proposer=substr(request_key,1,instr(request_key,'/')-1) WHERE proposer IS NULL",
  );
  const one = (s, ...args) => db.prepare(s).get(...args);
  const update = (s, ...args) => db.prepare(s).run(...args).changes;
  const paused = () => !!one("SELECT paused FROM control").paused;
  const ready = (p) =>
    live &&
    providers.includes(p) &&
    !!env["DISPATCH_" + p.toUpperCase()] &&
    (p === "codex" || !!targets[p]);
  // An authenticated idle poll is a heartbeat. During synchronous review the worker cannot poll.
  db.exec(
    "CREATE TABLE IF NOT EXISTS worker_health (agent TEXT PRIMARY KEY, seen INTEGER)",
  );
  const offlineNotice =
    "Your Windows Codex runner appears offline. Please ask ChatGPT manually. This task won't run automatically when the PC reconnects.";
  function health() {
    const seen =
      one("SELECT seen FROM worker_health WHERE agent='codex'")?.seen ?? null;
    const busy = one(
      "SELECT 1 FROM jobs WHERE agent='codex' AND state IN ('running','expired','stopping','uncertain')",
    );
    const status = !ready("codex")
      ? "disabled"
      : paused()
        ? "paused"
        : busy
          ? "busy"
          : seen === null || now() - seen >= 180000 || seen > now()
            ? "offline"
            : "online";
    return {
      status,
      last_poll_ms: seen,
      ...(status === "offline"
        ? {
            notice:
              "Windows runner unavailable. Ask ChatGPT manually for new work.",
          }
        : {}),
    };
  }
  function present(job, summary = false) {
    const data = summary ? { id: job.id, state: job.state } : job;
    if (job.state !== "manual") return data;
    return {
      ...data,
      notice: offlineNotice,
      manual_prompt:
        "Please review project " +
        job.project +
        " manually. Do not dispatch this task.\n" +
        job.prompt,
    };
  }
  function checkQueue() {
    if (health().status === "offline") {
      const changed = update(
        "UPDATE jobs SET state='manual' WHERE agent='codex' AND state='queued'",
      );
      if (changed) console.warn(changed + " queued task(s): " + offlineNotice);
    }
  }
  const expire = () =>
    update(
      "UPDATE jobs SET state='expired' WHERE state='running' AND deadline<=?",
      now(),
    );
  function claim(p) {
    expire();
    if (!ready(p) || paused()) return null;
    return (
      one(
        `UPDATE jobs SET state='running',run=?,deadline=?,attempts=attempts+1
      WHERE id=(SELECT id FROM jobs WHERE state='queued' AND agent=? AND due<=?
      ORDER BY rowid LIMIT 1) AND NOT EXISTS(SELECT 1 FROM jobs WHERE agent=? AND state IN ('running','expired','stopping','uncertain'))
      RETURNING *`,
        randomUUID(),
        now() + 1800000,
        p,
        now(),
        p,
      ) || null
    );
  }
  function call(role, name, a = {}) {
    if (!roles.includes(role) || !names(role).includes(name)) fail("Forbidden");
    expire();
    if (name === "claim_task") {
      checkQueue();
      update("INSERT OR REPLACE INTO worker_health VALUES('codex',?)", now());
      return claim("codex");
    }
    checkQueue();
    if (name === "pause_dispatcher") {
      if (!["on", "off"].includes(a.mode)) fail("Expected on/off");
      update("UPDATE control SET paused=?", Number(a.mode === "on"));
      return { paused: paused() };
    }
    if (name === "get_agent_status")
      return {
        live,
        paused: paused(),
        configured: providers.filter(ready),
        codex_runner: health(),
        counts: db
          .prepare(
            "SELECT agent,state,count(*) AS jobs FROM jobs GROUP BY agent,state",
          )
          .all(),
      };
    if (name === "list_tasks")
      return db
        .prepare(
          "SELECT id,project,agent,proposer,state,created,attempts FROM jobs ORDER BY rowid DESC LIMIT 50",
        )
        .all();
    if (name === "create_task") {
      const key = role + "/" + field(a, "key"),
        project = field(a, "project").toLowerCase(),
        prompt = field(a, "prompt", 4000);
      if (
        !providers.includes(a.agent) ||
        !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(project)
      )
        fail("Invalid agent or project");
      update(
        "INSERT OR IGNORE INTO jobs(id,request_key,project,agent,prompt,state,created,proposer) SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM jobs WHERE proposer=? AND state IN ('draft','manual'))<50",
        randomUUID(),
        key,
        project,
        a.agent,
        prompt,
        a.agent === "codex" && health().status === "offline"
          ? "manual"
          : "draft",
        now(),
        role,
        role,
      );
      const job = one("SELECT * FROM jobs WHERE request_key=?", key);
      if (!job) fail("Draft limit reached");
      if (
        job.prompt !== prompt ||
        job.agent !== a.agent ||
        job.project !== project
      )
        fail("Key conflict");
      return present(job, role !== "owner");
    }
    const id = field(a, "id");
    const read = () => one("SELECT * FROM jobs WHERE id=?", id);
    const j = read();
    if (!j || (role !== "owner" && j.agent !== role)) fail("Unknown task");
    if (
      name === "get_task_status" ||
      (name === "dispatch_task" && j.state === "manual")
    )
      return present(j);
    if (name === "dispatch_task") {
      if (!ready(j.agent) || paused()) fail("Disabled, paused or unconfigured");
      if (
        !update(
          "UPDATE jobs SET state=? WHERE id=? AND state='draft'",
          j.agent === "codex" && health().status === "offline"
            ? "manual"
            : "queued",
          id,
        )
      )
        fail("Already handled");
    }
    if (name === "confirm_stopped") {
      if (
        !update(
          "UPDATE jobs SET state='cancelled' WHERE id=? AND run=? AND state IN ('stopping','expired','uncertain')",
          id,
          field(a, "run"),
        )
      )
        fail("Run closed");
    }
    if (name === "cancel_task")
      update(
        "UPDATE jobs SET state=CASE WHEN state IN ('draft','manual','queued') THEN 'cancelled' ELSE 'stopping' END WHERE id=? AND state IN ('draft','manual','queued','running','expired','uncertain')",
        id,
      );
    if (name === "submit_result") {
      const result = field(a, "result", 18000);
      if (
        !["failed", "completed"].includes(a.status) ||
        !j.run ||
        j.run !== a.run
      )
        fail("Invalid run");
      if (j.state === a.status && j.result === result)
        return { state: j.state };
      if (
        !update(
          "UPDATE jobs SET state=?,result=? WHERE id=? AND run=? AND state IN ('running','expired','stopping','uncertain')",
          a.status,
          result,
          id,
          a.run,
        )
      )
        fail("Run closed");
      if (role === "codex")
        update("INSERT OR REPLACE INTO worker_health VALUES('codex',?)", now());
      return { state: a.status };
    }
    return present(read());
  }
  async function tick(p) {
    if (p !== "claude") fail("Unknown webhook");
    checkQueue();
    const j = claim(p);
    if (!j) return;
    const { url, token } = targets[p];
    const payload = {
      id: j.id,
      run: j.run,
      project: j.project,
      prompt: j.prompt,
    };
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer " + token,
    };
    if (p === "claude")
      Object.assign(headers, {
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "anthropic-version": "2023-06-01",
      });
    let status,
      delay = 0;
    try {
      const response = await send(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers,
        body: JSON.stringify(
          p === "claude" ? { text: JSON.stringify(payload) } : payload,
        ),
      });
      status = response.status;
      if (status >= 200 && status < 300) {
        const info = await response.json();
        update(
          "UPDATE jobs SET session_id=?, session_url=? WHERE id=? AND run=?",
          field(info, "claude_code_session_id", 512),
          field(info, "claude_code_session_url", 2048),
          j.id,
          j.run,
        );
        return;
      }
      const hint = response.headers?.get("retry-after");
      if (hint)
        delay = /^\d+$/.test(hint)
          ? Number(hint) * 1000
          : Date.parse(hint) - now();
      if (!Number.isFinite(delay)) delay = 0;
    } catch {
      status = 0;
    }

    // Only retry a known rejection. An ambiguous delivery could already be spending quota.
    const retry = status === 429 && j.attempts < 3;
    update(
      "UPDATE jobs SET state=?,due=?,result=? WHERE id=? AND run=? AND state='running'",
      retry
        ? "queued"
        : !status || status >= 500 || status === 408
          ? "uncertain"
          : "failed",
      now() + Math.max(delay, 60000 * j.attempts),
      retry
        ? null
        : "Check remote history before retry. HTTP " + (status || "unknown"),
      j.id,
      j.run,
    );
  }
  const server = createServer(async (req, res) => {
    const reply = (code, value) =>
      res
        .writeHead(code, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        .end(JSON.stringify(value));
    const auth = req.headers.authorization || "";
    const role = auth.startsWith("Bearer ") && keys.get(auth.slice(7));
    if (!role) return reply(401);
    if (req.url !== "/mcp" || req.method !== "POST" || req.headers.origin)
      return reply(405);
    let id = null;
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const piece of req) {
        raw += piece;
        if (raw.length > 65536) return reply(413);
      }
      const m = JSON.parse(raw);
      id = m.id;
      const ok = (result) => reply(200, { jsonrpc: "2.0", id, result });
      if (m.jsonrpc !== "2.0") return reply(400);
      if (id === undefined) return reply(202);
      if (m.method === "initialize")
        return ok({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "nexus-dispatcher", version: "0.1.0" },
        });
      if (m.method === "ping") return ok({});
      if (m.method === "tools/list")
        return ok({ tools: names(role).map(describe) });
      if (m.method === "tools/call") {
        const value = call(role, m.params?.name, m.params?.arguments);
        return ok({ content: [{ type: "text", text: JSON.stringify(value) }] });
      }
      reply(200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unknown method" },
      });
    } catch (e) {
      reply(200, {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message:
            e instanceof RangeError
              ? e.message
              : "Invalid request or internal error",
        },
      });
    }
  });
  return {
    call,
    tick,
    server,
    close() {
      server.close();
      db.close();
    },
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.umask(0o077);
  const service = dispatcher(process.env);
  service.server.listen(Number(process.env.PORT || 4782), "127.0.0.1");
  setInterval(() => {
    service.tick("claude").catch(() => console.error("Queue error", "claude"));
  }, 3000);
}
