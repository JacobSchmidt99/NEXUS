import test from "node:test";
import assert from "node:assert/strict";
import { sql, resetLocalDb } from "./db";
import { handleDispatch } from "./dispatch";
Reflect.set(process.env, "NODE_ENV", "test");
const keys = {
  owner: "o".repeat(40),
  claude: "c".repeat(40),
  claude_request: "q".repeat(40),
  codex: "x".repeat(40),
  grok: "g".repeat(40),
};
async function call(role: keyof typeof keys, name: string, args: object = {}) {
  const response = await handleDispatch(
    new Request("https://example.invalid/api/dispatch/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + keys[role] },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const data = await response.json();
  if (data.error) throw Error(data.error.message);
  return JSON.parse(data.result.content[0].text);
}
test("hosted dispatch with synthetic accounts and mocked routines", async (t) => {
  assert.ok(!process.env.DATABASE_URL && !process.env.CURSOR_APP_ID);
  const original = global.fetch;
  t.after(async () => {
    global.fetch = original;
    await resetLocalDb();
  });
  await sql(
    "insert into users(id,email,password_hash) values('test','dispatch@example.invalid','unused')",
  );
  Object.assign(process.env, {
    DISPATCH_OWNER_ID: "test",
    DISPATCH_LIVE: "yes",
    DISPATCH_ROUTES: "grok>codex,grok>claude",
    CLAUDE_URL:
      "https://api.anthropic.com/v1/claude_code/routines/trig_test/fire",
    CLAUDE_TOKEN: "sk-ant-oat01-mock",
  });
  for (const [role, value] of Object.entries(keys))
    process.env["DISPATCH_" + role.toUpperCase()] = value;
  const args = {
    key: "first",
    agent: "codex",
    prompt: "sample",
    project: "Nexus",
  };
  await assert.rejects(
    call("grok", "pause_dispatcher", { mode: "on" }),
    /Forbidden/,
  );
  assert.equal((await call("grok", "create_task", args)).state, "manual");
  assert.equal(await call("codex", "claim_task"), null);
  await sql("update dispatch_control set seen=now()-interval '120 seconds'");
  assert.equal((await call("owner","get_agent_status")).codex_runner,"online");
  await assert.rejects(call("claude","create_task",args),/Forbidden/);
  await assert.rejects(call("claude_request","submit_result",{}),/Forbidden/);
  const next = { ...args, key: "second" };
  const task = await call("grok", "create_task", next);
  assert.equal(task.state, "queued");
  const job = await call("codex", "claim_task");
  assert.equal(task.id, job.id);
  assert.equal(await call("codex", "claim_task"), null);
  await assert.rejects(call("claude", "get_task_status", task), /Unknown/);
  await sql(
    "update dispatch_jobs set deadline=now()-interval '1 hour' where state='running'",
  );
  await sql("update dispatch_control set seen=now()-interval '1 hour'");
  const status = await call("owner", "get_agent_status");
  assert.equal(status.busy, false);
  assert.equal(status.blockers[0].id, job.id);
  assert.equal(status.codex_runner,"blocked");
  assert.equal(await call("codex","claim_task"),null);
  const held=await call("grok","create_task",{...args,key:"blocked"});
  assert.ok(held.notice.includes(job.id));
  const done = {
    id: job.id,
    run: job.run,
    result: "k".repeat(8000)+"\u0000finished for-grok",
    status: "completed",
  };
  await call("codex", "submit_result", done);
  await call("codex", "submit_result", done);
  assert.equal(
    (
      await sql(
        "select id from memory_notes where tags='dispatcher,handoff-result'",
      )
    ).length,
    1,
  );
  assert.ok(String((await sql("select body from memory_notes where source='codex'"))[0].body).endsWith("kfinished for-grok"));
  let count = 0;
  global.fetch = async () => {
    count++;
    return new Response("{}", {
      status: 429,
      headers: { "retry-after": "3600" },
    });
  };
  const other = { ...args, key: "third", agent: "claude" };
  assert.equal((await call("grok", "create_task", other)).state, "manual");
  await assert.rejects(
    call("grok", "create_task", { ...other, key: "fourth" }),
    /rate limited/,
  );
  assert.equal(count, 1);
  await sql("update dispatch_control set claude_after=null");
  global.fetch = async () => {
    count++;
    return Response.json({ claude_code_session_id: "session" });
  };
  const task2 = await call("grok", "create_task", { ...other, key: "fourth" });
  assert.equal(task2.state, "running");
  assert.equal(
    (await call("owner", "get_task_status", task2)).session_id,
    "session",
  );
  await call("grok", "create_task", { ...other, key: "fourth" });
  assert.equal(count, 2);
  const returned = await call("owner", "get_task_status", task2);
  await call("claude", "submit_result", {
    ...done,
    id: returned.id,
    run: returned.run,
  });
  assert.equal(
    (await sql("select id from memory_notes where source='claude'")).length,
    1,
  );
  await call("owner", "pause_dispatcher", { mode: "on" });
  const paused = await call("grok", "create_task", { ...other, key: "paused" });
  assert.equal(paused.state, "draft");
  assert.equal(count, 2);
  await call("owner", "pause_dispatcher", { mode: "off" });
  process.env.DISPATCH_LIVE = "no";
  const fallback = await call("grok", "create_task", {
    ...args,
    key: "disabled",
  });
  assert.match(fallback.notice, /offline or disabled/);
  assert.match(fallback.manual_prompt, /sample/);
  process.env.DISPATCH_LIVE = "yes";
  await call("codex", "claim_task");
  assert.equal(
    (await call("owner", "dispatch_task", fallback)).state,
    "manual",
  );
  assert.equal(await call("codex", "claim_task"), null);
  await sql("update dispatch_limits set used=10 where bucket='grok-draft'");
  await assert.rejects(
    call("grok", "create_task", { ...args, key: "limited" }),
    /rate limit/,
  );
  assert.equal(
    (
      await handleDispatch(
        new Request("https://example.invalid", { method: "POST" }),
      )
    ).status,
    401,
  );
});
