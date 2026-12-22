import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatcher } from "./service.mjs";
import { review, decodeReply } from "./runner.mjs";
const env = {
  DISPATCH_DB: ":memory:",
  DISPATCH_LIVE: "yes",
  DISPATCH_OWNER: "o".repeat(36),
  DISPATCH_GROK: "g".repeat(36),
  DISPATCH_CLAUDE: "a".repeat(36),
  DISPATCH_CODEX: "x".repeat(36),
  GROK_URL: "https://example.invalid/routine",
  GROK_TOKEN: "g",
  CLAUDE_TOKEN: "c",
  CLAUDE_URL: "https://api.anthropic.com/v1/claude_code/routines/example/fire",
};
const args = {
  key: "unique",
  project: "Nexus",
  agent: "codex",
  prompt: "Review sample",
};
function setup(
  t,
  override = {},
  send = async () => ({ status: 200 }),
  connected = true,
) {
  let clock = 0;
  const d = dispatcher({ ...env, ...override }, send, () => clock);
  t.after(() => d.close());
  if (connected && !override.DISPATCH_DB) d.call("codex", "claim_task");
  const owner = (...a) => d.call("owner", ...a);
  const start = (agent = "codex") =>
    owner("dispatch_task", owner("create_task", { ...args, agent }));
  return { ...d, owner, start, advance: (ms = 2000000) => (clock += ms) };
}
test("disabled default and scoped credentials", (t) => {
  const d = setup(t, { DISPATCH_LIVE: undefined });
  assert.throws(() => d.start());
  assert.throws(() => d.call("grok", "dispatch_task"));
  assert.throws(() =>
    dispatcher({ ...env, DISPATCH_CODEX: env.DISPATCH_OWNER }),
  );
});
test("deduplicate, claim once, reject stale or cross-agent callbacks", (t) => {
  const d = setup(t),
    j = d.start();
  assert.equal(d.owner("create_task", args).id, j.id);
  assert.throws(() => d.start());
  assert.throws(() => d.owner("create_task", { ...args, prompt: "different" }));
  const job = d.call("codex", "claim_task");
  assert.equal(d.call("codex", "claim_task"), null);
  const a = { ...job, status: "completed", result: "ok" };
  assert.throws(() => d.call("grok", "submit_result", a));
  assert.throws(() => d.call("codex", "submit_result", { ...a, run: "bad" }));
  for (let i = 0; i < 2; i++)
    assert.equal(d.call("codex", "submit_result", a).state, "completed");
  assert.equal(d.owner("get_task_status", j).result, "ok");
});
test("restart retains queue and pause; expiration closes stale job", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-"));
  const config = { DISPATCH_DB: join(dir, "test.db") };
  const first = dispatcher({ ...env, ...config }, undefined, () => 0);
  first.call("codex", "claim_task");
  const j = first.call("owner", "create_task", args);
  first.call("owner", "dispatch_task", j);
  first.call("owner", "pause_dispatcher", { mode: "on" });
  first.close();
  const d = setup(t, config);
  assert.equal(d.call("codex", "claim_task"), null);
  d.owner("pause_dispatcher", { mode: "off" });
  assert.equal(d.call("codex", "claim_task").id, j.id);
  d.advance();
  assert.equal(d.owner("get_task_status", j).state, "expired");
  t.after(() => rmSync(dir, { recursive: true }));
});
for (const agent of ["claude"])
  test(agent + " accepts then reports separately", async (t) => {
    let request;
    const d = setup(t, {}, async (url, opts) => {
      request = opts;
      return {
        status: 200,
        json: async () => ({
          claude_code_session_id: "session",
          claude_code_session_url: "https://example.invalid/session",
        }),
      };
    });
    const j = d.start(agent);
    await d.tick(agent);
    assert.equal(d.owner("get_task_status", j).session_id, "session");
    let body = JSON.parse(request.body);
    if (agent === "claude") body = JSON.parse(body.text);
    assert.equal(body.id, j.id);
    assert.equal(d.owner("get_task_status", j).state, "running");
    d.call(agent, "submit_result", {
      ...body,
      status: "completed",
      result: "done",
    });
    assert.equal(d.owner("get_task_status", j).state, "completed");
  });
test("retry 429 only, never replay ambiguous sends", async (t) => {
  let calls = 0;
  const d = setup(t, {}, async () => {
    if (++calls === 1) return { status: 429 };
    throw Error();
  });
  const j = d.start("claude");
  await d.tick("claude");
  await d.tick("claude");
  assert.equal(calls, 1);
  d.advance();
  await d.tick("claude");
  await d.tick("claude");
  assert.equal(calls, 2);
  assert.equal(d.owner("get_task_status", j).state, "uncertain");
});
test("MCP transport requires token and supports cancellation", async (t) => {
  const d = setup(t);
  await new Promise((resolve) => d.server.listen(0, "127.0.0.1", resolve));
  const post = (key, name, a) =>
    fetch("http://127.0.0.1:" + d.server.address().port + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name, arguments: a },
      }),
    });
  assert.equal((await post("bad")).status, 401);
  const j = d.start();
  const r = await (
    await post(env.DISPATCH_OWNER, "cancel_task", { id: j.id })
  ).json();
  assert.equal(JSON.parse(r.result.content[0].text).state, "cancelled");
  assert.equal(d.call("codex", "claim_task"), null);
});
test("Codex refuses API auth and strips dispatcher secrets", () => {
  const e = { ...env, REVIEW_DIR: "/tmp" };
  assert.throws(() => review("x", { ...e, OPENAI_API_KEY: "demo" }));
  assert.throws(() => review("x", e, () => ({ status: 0, stdout: "API key" })));
  assert.equal(
    review("x", e, (bin, args, opts) => {
      assert.equal(opts.env.DISPATCH_OWNER, undefined);
      if (args[0] === "login")
        return { status: 0, stderr: "Logged in using ChatGPT" };
      assert.ok(args.includes("read-only"));
      return { status: 0, stdout: "ok" };
    }),
    "ok",
  );
});
test("agent can suggest another provider without activating it", (t) => {
  const d = setup(t);
  const draft = d.call("grok", "create_task", args);
  assert.equal(draft.state, "draft");
  assert.throws(() => d.call("grok", "dispatch_task", draft));
  assert.equal(d.call("codex", "claim_task"), null);
  d.owner("dispatch_task", draft);
  assert.equal(d.call("codex", "claim_task").id, draft.id);
});
test("Grok is only a proposer even with legacy secrets", async (t) => {
  const d = setup(t);
  assert.throws(() => d.start("grok"));
  await assert.rejects(d.tick("grok"));
  assert.deepEqual(d.owner("get_agent_status").configured, ["claude", "codex"]);
  for (let i = 0; i < 50; i++)
    d.call("grok", "create_task", { ...args, key: String(i) });
  assert.throws(() => d.call("grok", "create_task", args), /limit/);
  assert.equal(d.owner("list_tasks")[0].proposer, "grok");
});
for (const cancel of [true, false])
  test("hold provider slot after " + (cancel ? "cancel" : "expiry"), (t) => {
    const d = setup(t);
    d.start();
    const j = d.call("codex", "claim_task");
    d.owner("dispatch_task", d.owner("create_task", { ...args, key: "next" }));
    if (cancel) d.owner("cancel_task", j);
    else d.advance();
    assert.equal(d.call("codex", "claim_task"), null);
    if (cancel) {
      assert.throws(() => d.call("codex", "confirm_stopped", j));
      d.owner("confirm_stopped", j);
    } else {
      d.call("codex", "submit_result", {
        ...j,
        result: "late",
        status: "completed",
      });
      assert.equal(d.owner("get_task_status", j).result, "late");
    }
    assert.ok(d.call("codex", "claim_task"));
  });
test("closed result clears pending while temporary errors retry", () => {
  assert.equal(
    decodeReply({ error: { message: "Run closed" } }, "submit_result"),
    null,
  );
  assert.throws(() =>
    decodeReply(
      { error: { message: "database unavailable" } },
      "submit_result",
    ),
  );
});
test("respect Retry-After", async (t) => {
  let calls = 0;
  const d = setup(t, {}, async () => {
    calls++;
    return { status: 429, headers: new Headers({ "retry-after": "3600" }) };
  });
  d.start("claude");
  await d.tick("claude");
  d.advance();
  await d.tick("claude");
  assert.equal(calls, 1);
  d.advance();
  await d.tick("claude");
  assert.equal(calls, 2);
});

test("no first check-in gives Grok a manual ChatGPT prompt without a replay", (t) => {
  const d = setup(t, {}, undefined, false);
  const handoff = d.call("grok", "create_task", args);
  assert.equal(handoff.state, "manual");
  assert.match(handoff.notice, /offline.*ChatGPT manually/);
  assert.ok(handoff.manual_prompt.includes(args.prompt));
  assert.equal(d.call("codex", "claim_task"), null);
  assert.equal(d.owner("dispatch_task", handoff).state, "manual");
  assert.equal(d.call("codex", "claim_task"), null);
  assert.equal(d.call("grok", "create_task", args).id, handoff.id);
  assert.equal(d.owner("cancel_task", handoff).state, "cancelled");
});
test("stale poll during approval leaves task manual while Claude still queues", (t) => {
  const d = setup(t);
  const j = d.owner("create_task", args);
  d.advance(179999);
  assert.equal(d.owner("get_agent_status").codex_runner.status, "online");
  d.advance(1);
  assert.equal(d.owner("get_agent_status").codex_runner.status, "offline");
  assert.equal(d.owner("dispatch_task", j).state, "manual");
  const other = d.owner("create_task", {
    ...args,
    key: "other",
    agent: "claude",
  });
  assert.equal(d.owner("dispatch_task", other).state, "queued");
});
test("reconnect cannot claim a stale queued task", (t) => {
  const d = setup(t),
    j = d.start();
  d.advance(180001);
  assert.equal(d.call("codex", "claim_task"), null);
  assert.equal(d.owner("get_task_status", j).state, "manual");
  assert.equal(d.owner("get_agent_status").codex_runner.status, "online");
});
test("busy is not offline and disabled pilot keeps drafts", (t) => {
  const d = setup(t);
  d.start();
  d.call("codex", "claim_task");
  d.advance(90000);
  assert.equal(d.owner("get_agent_status").codex_runner.status, "busy");
  const off = setup(t, { DISPATCH_LIVE: undefined });
  assert.equal(off.owner("create_task", args).state, "draft");
});
