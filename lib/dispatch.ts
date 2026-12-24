import { boundedRoute, reviewEnabled, reviewKey, takeStep, finishStep, returnReview } from "./review-loop";
import { randomUUID } from "node:crypto";
import { sql } from "./db";
import { readLimitedText } from "./limit";

const tools = {
  create_task: "key project agent prompt",
  finish_review: "key status summary",
  dispatch_task: "id",
  list_tasks: "",
  get_task_status: "id",
  get_agent_status: "",
  cancel_task: "id",
  confirm_stopped: "id run",
  pause_dispatcher: "mode",
  claim_task: "",
  submit_result: "id run status result",
};
const permissions: Record<string, string[]> = {
  owner: Object.keys(tools).filter(
    (k) => !["claim_task", "submit_result", "finish_review"].includes(k),
  ),
  grok: ["create_task"],
  chatgpt: ["create_task"],
  claude_request: ["create_task"],
  claude: ["get_task_status", "submit_result"],
  codex: ["claim_task", "submit_result"],
};
const active = "('running','expired','uncertain','stopping')";
type Job = {
  id: string;
  owner_id: string;
  proposer: string;
  request_key: string;
  project: string;
  agent: string;
  state: string;
  prompt: string;
  run: string;
  result: string;
};
type Args = Record<string, string>;
function reject(message: string): never {
  throw new RangeError(message);
}
function field(a: Args, k: string, max = 100) {
  const v = a?.[k];
  if (typeof v !== "string" || !v.trim() || v.length > max)
    reject("Invalid " + k);
  return v.trim();
}
function view(j: Job, summary = false) {
  const value = summary ? { id: j.id, state: j.state } : j;
  if (j.state === "uncertain" || j.state === "expired")
    return {
      ...value,
      notice: "Check the existing run before retrying. It may still be active.",
    };
  if (j.state !== "manual") return value;
  const name = j.agent === "codex" ? "ChatGPT" : "Claude";
  return {
    ...value,
    notice:
      (j.agent === "codex"
        ? "Windows Codex runner offline or disabled. Ask "
        : "Automatic delivery unavailable. Ask ") +
      name +
      " manually. No automatic replay.",
    manual_prompt: "Review " + j.project + " without dispatching.\n" + j.prompt,
  };
}
async function limit(owner: string, key: string, max: number) {
  return (
    (
      await sql(
        `insert into dispatch_limits as l values($1,$2,now(),1)
 on conflict(owner_id,bucket) do update set
 used=case when l.since<=now()-interval '1 minute' then 1 else l.used+1 end,
 since=case when l.since<=now()-interval '1 minute' then now() else l.since end
 where l.used<$3 or l.since<=now()-interval '1 minute' returning used`,
        [owner, key, max],
      )
    ).length > 0
  );
}
function claudeConfig() {
  const url = process.env.CLAUDE_URL,
    token = process.env.CLAUDE_TOKEN;
  if (
    !url ||
    !token?.startsWith("sk-ant-oat01-") ||
    !/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[a-zA-Z0-9_-]+\/fire$/.test(
      url,
    )
  )
    return null;
  return { url, token };
}
async function fire(j: Job, config: { url: string; token: string }) {
  const params = [j.owner_id, j.id, j.run];
  try {
    const r = await fetch(config.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        authorization: "Bearer " + config.token,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        text: JSON.stringify({
          id: j.id,
          run: j.run,
          project: j.project,
          prompt: j.prompt,
        }),
      }),
    });
    if (r.ok) {
      const info = await r.json();
      if (typeof info.claude_code_session_id !== "string") throw Error();
      await sql(
        "update dispatch_jobs set session_id=$4,session_url=$5 where owner_id=$1 and id=$2 and run=$3",
        [
          ...params,
          info.claude_code_session_id,
          info.claude_code_session_url ?? null,
        ],
      );
      return;
    }
    if (r.status === 429) {
      const hint = r.headers.get("retry-after") || "3600";
      const seconds = /^\d+$/.test(hint)
        ? Number(hint)
        : (Date.parse(hint) - Date.now()) / 1000;
      await sql(
        "update dispatch_control set claude_after=now()+$2::double precision*interval '1 second' where owner_id=$1",
        [j.owner_id, Number.isFinite(seconds) ? Math.max(60, seconds) : 3600],
      );
    }
    if (r.status < 400 || r.status >= 500 || r.status === 408) throw Error();
    await sql(
      "update dispatch_jobs set state=case when state='stopping' then 'cancelled' else 'manual' end where owner_id=$1 and id=$2 and run=$3 and state in ('running','stopping')",
      params,
    );
  } catch {
    await sql(
      "update dispatch_jobs set state='uncertain' where owner_id=$1 and id=$2 and run=$3 and state='running'",
      params,
    );
  }
}

async function execute(owner: string, role: string, name: string, a: Args) {
  const live = process.env.DISPATCH_LIVE === "yes";
  // A normal idle poll needs only this statement after the per-role rate check.
  // Do not refresh a stale heartbeat before the full path checks queued jobs.
  if (name === "claim_task") {
    const idle = await sql(
      `update dispatch_control set seen=now()
       where owner_id=$1 and not exists (
         select 1 from dispatch_jobs where owner_id=$1 and agent='codex'
         and state in ('queued','running','stopping','expired','uncertain')
       ) returning seen`, [owner]);
    if (idle.length) return null;
  }
  await sql(
    "insert into dispatch_control(owner_id) values($1) on conflict do nothing",
    [owner],
  );
  await sql(
    "update dispatch_jobs set state='expired' where owner_id=$1 and state='running' and deadline<=now()",
    [owner],
  );
  const [control] = await sql<{
    paused: boolean;
    online: boolean;
    cooldown: boolean;
    stopped: string[];
  }>(
    `select paused, array(select agent from sky_pauses where user_id=$1) as stopped,
 coalesce(seen>now()-interval '180 seconds',false) as online, claude_after>now() as cooldown from dispatch_control where owner_id=$1`,
    [owner],
  );
  const blockers = await sql<Job>(
    `select id,state,agent,run from dispatch_jobs where owner_id=$1 and state in ${active}`,
    [owner],
  );
  const busy = blockers.some(
    (b) => b.agent === "codex" && b.state === "running",
  );
  const blocked = blockers.find(b=>b.agent==="codex" && b.state!=="running");
  const available =
    live && !!process.env.DISPATCH_CODEX && (control.online || busy);
  if (!available)
    await sql(
      "update dispatch_jobs set state='manual' where owner_id=$1 and state='queued' and agent='codex'",
      [owner],
    );
  if (name === "get_agent_status")
    return {
      live,
      ...control,
      busy,
      blockers,
      codex_runner:
        !live || !process.env.DISPATCH_CODEX
          ? "disabled"
          : control.paused || control.stopped.includes("codex")
            ? "paused"
            : blocked ? "blocked" : busy
              ? "busy"
              : control.online
                ? "online"
                : "offline",
    };
  if (name === "pause_dispatcher") {
    if (!["on", "off"].includes(a.mode)) reject("Expected on/off");
    await sql("update dispatch_control set paused=$2 where owner_id=$1", [
      owner,
      a.mode === "on",
    ]);
    return { paused: a.mode === "on" };
  }
  if (name === "list_tasks")
    return sql(
      `select id,agent,project,proposer,state,run,created from dispatch_jobs where owner_id=$1 order by (state in ${active}) desc,created desc limit 50`,
      [owner],
    );
  if (name === "claim_task") {
    await sql("update dispatch_control set seen=now() where owner_id=$1", [
      owner,
    ]);
    if (!live || control.paused || control.stopped.includes("codex") || blockers.some((b) => b.agent === "codex"))
      return null;
    const [j] = await sql<Job>(
      `update dispatch_jobs set run=$2,state='running',deadline=now()+interval '30 minutes'
   where id=(select id from dispatch_jobs j
     where owner_id=$1 and agent='codex' and state='queued'
       and (proposer<>'grok' or request_key not like 'review:%' or
         ($3::boolean and exists(select 1 from review_steps s
           join active_memories m on m.id=s.brief_id and m.user_id=s.owner_id
           where s.owner_id=j.owner_id and s.ticket=substring(j.request_key from 8)
             and s.state='used' and s.created>now()-interval '24 hours')))
     order by created limit 1) and state='queued' and not exists (select 1 from sky_pauses where user_id=$1 and agent='codex') returning *`,
      [owner, randomUUID(), reviewEnabled(owner) && !control.stopped.includes("grok")],
    );
    return j ?? null;
  }
  const config = claudeConfig();
  const enabled = (agent: string) =>
    agent === "codex"
      ? available
      : live && config && process.env.DISPATCH_CLAUDE;
  let id: string;
  if (role === "grok" && (boundedRoute() || name === "finish_review" ||
      (typeof a.key === "string" && a.key.trim().startsWith("review:")))) {
    const key = field(a, "key");
    if (!reviewEnabled(owner) || !/^review:[a-f0-9-]{36}$/.test(key) ||
        control.paused || control.stopped.includes("grok")) reject("Review unavailable");
    if (name === "finish_review") {
      const status = field(a, "status");
      if (!["done","blocked"].includes(status)) reject("Expected done or blocked");
      const note = await finishStep(owner,key,status,field(a,"summary",1200));
      if (!note) reject("Review already closed or unavailable");
      return {state:status,id:note.id};
    }
    if (name !== "create_task" || a.project !== "nexus" || a.agent !== "codex" ||
        blocked || control.stopped.includes("codex")) reject("Review blocked");
    if (!(await limit(owner, "grok-draft", 10))) reject("Draft rate limit");
    const prompt = field(a, "prompt", 4000);
    const task = await takeStep(owner,key,prompt,available);
    if (!task) reject("Invalid, expired or used review key");
    if (task.state === "manual") return {...task,manual_prompt:
      "Windows runner offline. Ask ChatGPT manually. No automatic replay.\n"+prompt};
    return task;
  }
  if (name === "create_task") {
    const agent = field(a, "agent"),
      key = field(a, "key"),
      project = field(a, "project", 80).toLowerCase(),
      prompt = field(a, "prompt", 4000);
    if (
      !["claude", "codex"].includes(agent) ||
      !/^([a-z0-9]+-)*[a-z0-9]+$/.test(project)
    )
      reject("Invalid target");
    if (!(await limit(owner, role + "-draft", 10))) reject("Draft rate limit");
    await sql(
      `insert into dispatch_jobs(id,owner_id,proposer,request_key,agent,project,prompt,state)
  select $1,$2,$3,$4,$5,$6,$7,$8 where (select count(*) from dispatch_jobs where owner_id=$2 and proposer=$3 and state='draft')<50 on conflict do nothing`,
      [
        randomUUID(),
        owner,
        role,
        key,
        agent,
        project,
        prompt,
        enabled(agent) ? "draft" : "manual",
      ],
    );
    const [draft] = await sql<Job>(
      "select * from dispatch_jobs where owner_id=$1 and proposer=$2 and request_key=$3",
      [owner, role, key],
    );
    if (
      !draft ||
      draft.agent !== agent ||
      draft.project !== project ||
      draft.prompt !== prompt
    )
      reject("Draft limit or key conflict");
    // Owner may explicitly pre-authorize specific trusted ingress credentials.
    const allowed = (process.env.DISPATCH_ROUTES || "")
      .split(",")
      .includes(role + ">" + agent);
    if (control.stopped.includes(role.replace("_request","")) || control.stopped.includes(agent) || !allowed || role === agent || draft.state !== "draft" || control.paused)
      return view(draft, role !== "owner");
    id = draft.id;
    name = "dispatch_task";
  } else id = field(a, "id");
  const read = async () =>
    (
      await sql<Job>(
        "select * from dispatch_jobs where owner_id=$1 and id=$2",
        [owner, id],
      )
    )[0];
  const j = await read();
  if (!j || (role !== "owner" && name !== "dispatch_task" && j.agent !== role))
    reject("Unknown task");
  const pair = [owner, id];
  if (name === "dispatch_task" && j.state === "draft") {
    if (control.paused || control.stopped.includes(j.agent)) reject("Paused");
    if (j.agent==="codex" && blocked && available) {
      return {id:j.id,state:"draft",notice:"Codex blocked by "+blocked.id+". Resolve the prior run before dispatching this draft."};
    }
    if (!enabled(j.agent))
      await sql(
        "update dispatch_jobs set state='manual' where owner_id=$1 and id=$2 and state='draft'",
        pair,
      );
    else if (j.agent === "codex")
      await sql(
        "update dispatch_jobs set state='queued' where owner_id=$1 and id=$2 and state='draft'",
        pair,
      );
    else {
      if (control.cooldown || blockers.some((b) => b.agent === "claude"))
        reject("Claude busy or rate limited. Draft retained.");
      const [started] = await sql<Job>(
        "update dispatch_jobs set state='running',run=$3,deadline=now()+interval '30 minutes' where owner_id=$1 and id=$2 and state='draft' and not exists (select 1 from sky_pauses where user_id=$1 and agent='claude') returning *",
        [...pair, randomUUID()],
      );
      if (started && config) await fire(started, config);
    }
  }
  if (name === "cancel_task")
    await sql(
      `update dispatch_jobs set state=case when state in ${active} then 'stopping' else 'cancelled' end where owner_id=$1 and id=$2 and state not in ('completed','failed')`,
      pair,
    );
  if (name === "confirm_stopped")
    await sql(
      "update dispatch_jobs set state='cancelled' where owner_id=$1 and id=$2 and run=$3 and state in ('expired','uncertain','stopping')",
      [...pair, field(a, "run")],
    );
  if (name === "submit_result") {
    if (
      !j.run ||
      j.run !== a.run ||
      !["completed", "failed"].includes(a.status)
    )
      reject("Invalid run");
    const result = field(a, "result", 18000).replaceAll("\u0000","").trim();
    if (!result) reject("Invalid run");
    if (j.state === a.status && j.result === result) return { state: j.state };
    const rows = await sql<{id:string;old_state:string}>(
      `with prior as (
      select id,state from dispatch_jobs where owner_id=$1 and id=$2 and run=$3 and state in ${active} for update
    ), done as (update dispatch_jobs j set state=$4,result=$5 from prior
      where j.id=prior.id returning j.*,prior.state as old_state), saved as (
    insert into memory_notes(id,user_id,body,kind,project,tags,source)
    select $6,owner_id,'Task '||id||' ['||state||'] '||result,'fact',project,'dispatcher,handoff-result',agent from done returning id) select saved.id,done.old_state from saved,done`,
      [...pair, j.run, a.status, result, randomUUID()],
    );
    if (!rows.length) reject("Run closed");
    if (role === "codex")
      await sql("update dispatch_control set seen=now() where owner_id=$1", [
        owner,
      ]);
    // The result is durable. Only the winning submit sends a separate envelope.
    // Never wake Grok on stale/cancelled jobs or send the raw result as instructions.
    if (role === "codex" && j.proposer === "grok" && rows[0].old_state === "running" &&
        j.request_key.startsWith("review:")) {
      const delivery = await returnReview(owner, j.request_key, {
        note: rows[0].id, status: a.status as "completed" | "failed",
      }).catch(()=>"uncertain");
      return {state:a.status,delivery};
    }
    return { state: a.status };
  }
  return view(await read(), role !== "owner" && name === "dispatch_task");
}

export async function handleDispatch(req: Request) {
  const owner = process.env.DISPATCH_OWNER_ID?.trim();
  const auth = req.headers.get("authorization");
  const matches = Object.keys(permissions).filter((k) => {
    const key = process.env["DISPATCH_" + k.toUpperCase()];
    return key && key.length >= 32 && auth === "Bearer " + key;
  });
  const unauthorized = () => new Response(null, { status: 401 });
  if (!owner || req.headers.has("origin")) return unauthorized();
  let boundKey: string | undefined;
  if (auth?.startsWith("Bearer nxr_")) {
    if (matches.length) return unauthorized();
    try { boundKey = await reviewKey(owner, auth.slice(7)); }
    catch { return new Response(null, {status:503}); }
    if (!boundKey) return unauthorized();
  } else if (matches.length !== 1 || (matches[0] === "grok" && boundedRoute())) {
    return unauthorized();
  }
  const role = boundKey ? "grok" : matches[0];
  let id: unknown = null;
  const reply = (result: unknown) =>
    Response.json(
      { jsonrpc: "2.0", id, result },
      { headers: { "cache-control": "no-store" } },
    );
  try {
    if (!(await limit(owner, role, 60)))
      return new Response(null, { status: 429 });
    const raw = await readLimitedText(req, 131072);
    if (raw === null) return new Response(null, { status: 413 });
    const m = JSON.parse(raw);
    id = m.id;
    if (m.jsonrpc !== "2.0") return new Response(null, { status: 400 });
    if (id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize")
      return reply({
        protocolVersion: "2025-06-18",
        serverInfo: { name: "nexus-dispatch", version: "0.2.0" },
        capabilities: { tools: {} },
      });
    if (m.method === "ping") return reply({});
    const allowedTools = boundKey
      ? ["create_task","finish_review"] : permissions[role];
    if (m.method === "tools/list")
      return reply({
        tools: allowedTools.map((name) => {
          const required = tools[name as keyof typeof tools]
            .split(" ")
            .filter(Boolean);
          return {
            name,
            description:
              name === "finish_review" ? "Close the current review using its review: key, status done or blocked, and a concise summary." :
              role === "grok" && boundedRoute() ? "Use the assigned review: key once for nexus, codex and one read-only prompt. Stop on manual or blocked." :
              name === "create_task"
                ? "Propose one review using stable key, project slug, agent claude or codex and prompt. Authorized routes can run immediately. Relay manual_prompt to user. No recursive handoffs."
                : name.replaceAll("_", " "),
            inputSchema: {
              type: "object",
              required,
              additionalProperties: false,
              properties: Object.fromEntries(
                required.map((k) => [k, { type: "string" }]),
              ),
            },
          };
        }),
      });
    const name = m.params?.name;
    if (m.method !== "tools/call" || !allowedTools.includes(name))
      reject("Forbidden");
    if (boundKey && (m.params.arguments?.key !== boundKey ||
        JSON.stringify(m.params.arguments).includes(auth!.slice(7))))
      reject("Invalid review arguments");
    return reply({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            await execute(owner, role, name, m.params.arguments ?? {}),
          ),
        },
      ],
    });
  } catch (e) {
    return Response.json({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32602,
        message:
          e instanceof RangeError
            ? e.message
            : "Request failed. Check status before retry.",
      },
    });
  }
}
