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
  await sql("insert into sky_pauses values('test','codex')");
  assert.equal(await call("codex","claim_task"), null);
  assert.equal((await call("owner","get_agent_status")).codex_runner,"paused");
  await sql("delete from sky_pauses where user_id='test' and agent='codex'");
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
  await sql("insert into sky_pauses values('test','claude')");
  const pausedClaude=await call('grok','create_task',{...other,key:'pausedClaude'});
  assert.equal(pausedClaude.state,'draft');
  await assert.rejects(call('owner','dispatch_task',{id:pausedClaude.id}),/Paused/);
  assert.equal(count,0);
  await sql("delete from sky_pauses where user_id='test' and agent='claude'");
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

test('sky isolation, paging, references, pause, restore and reset',async t=>{
  const {skyPage,skyAction}=await import('./sky');
  const {getMemory,deleteNote,saveMemory}=await import('./memory');
  t.after(resetLocalDb);
  assert.ok(!process.env.DATABASE_URL && !process.env.CURSOR_APP_ID);
  await sql("insert into users(id,email,password_hash) values('a','a@example.test','x'),('b','b@example.test','x')");
  const {GET, POST}=await import('../app/api/sky/route');
  const {authCookie}=await import('./auth');
  const url='http://localhost/api/sky';
  const cookie=authCookie('a',new Request(url)).split(';')[0];
  assert.equal((await GET(new Request(url,{headers:{authorization:'Bearer test'}}))).status,401);
  assert.equal((await GET(new Request(url,{headers:{cookie}}))).status,200);
  const mutation=(origin:string,owner:string)=>POST(new Request(url,{method:'POST',headers:{cookie,origin,'content-type':'application/json'},
    body:JSON.stringify({owner,action:'pause',agent:'grok',paused:true})}));
  assert.equal((await mutation('https://elsewhere.invalid','a')).status,403);
  assert.equal((await mutation('http://localhost','b')).status,403);
  assert.equal((await mutation('http://localhost','a')).status,200);
  const first=await saveMemory('a',{content:'Z'.repeat(1700),source:'claude',project:'Nexus'});
  assert.ok('id' in first);
  const id=first.id;
  const p=await skyPage('a');
  assert.equal(String(p.notes![0].preview).length,1200);
  assert.equal((await skyPage('a',null,p.version)).notes,null);
  assert.equal(await skyAction('b',{id,action:'send',agent:'chatgpt'}),false);
  assert.equal(await skyAction('a',{id,action:'send',agent:'claude'}),false);
  assert.equal(await skyAction('a',{id,action:'send',agent:'codex'}),false);
  assert.ok(await skyAction('a',{id,action:'send',agent:'chatgpt'}));
  const ref=(await skyPage('a')).notes![0];
  assert.deepEqual(ref.links,[id]);
  assert.ok(await skyAction('a',{id:ref.id,action:'answered'}));
  const stamp=(await getMemory('a',id))!.updated_at;
  await sql("insert into grok_handoff_dispatches(memory_id,user_id,status) values($1,'a','pending')",[id]);
  assert.equal(await deleteNote('b',id),false);
  assert.ok(await deleteNote('a',id));
  assert.equal(await getMemory('a',id),null);
  const {searchMemory,updateNote}=await import('./memory');
  assert.equal((await searchMemory('a','ZZZZZZ')).length,0);
  assert.equal(await updateNote('a',id,{content:'hidden'}),false);
  await sql("update grok_handoff_dispatches set status='sent' where memory_id=$1",[id]);
  assert.equal(await skyAction('b',{id,action:'restore'}),false);
  assert.ok(await skyAction('a',{id,action:'restore'}));
  assert.equal((await getMemory('a',id))?.body.length,1700);
  assert.equal((await getMemory('a',id))?.updated_at,stamp);
  assert.equal((await skyPage('a')).notes?.find(n=>n.id===id)?.delivery,'sent');
  assert.equal((await sql("insert into grok_handoff_dispatches(memory_id,user_id,status) values($1,'a','pending') on conflict do nothing returning memory_id",[id])).length,0);
  assert.ok(await deleteNote('a',id));
  await sql("update memory_notes set trashed_at=now()-interval '31 days' where trashed_at is not null");
  assert.equal(await skyAction('a',{id,action:'restore'}),false);
  await skyPage('a');
  assert.equal((await sql("select id from memory_notes where id=$1",[id])).length,0);
  const tooBig=await POST(new Request(url,{method:'POST',headers:{cookie,origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({text:'x'.repeat(3000)})}));
  assert.equal(tooBig.status,413);
  await sql("insert into memory_notes(id,user_id,body) select 'page-'||n,'a','note' from generate_series(1,502) n");
  const page=await skyPage('a');
  assert.equal(page.notes?.length,500);
  assert.ok(page.more);
  await saveMemory('a',{content:'arrived during paging'});
  const tail=await skyPage('a',page.notes![499]);
  assert.equal(tail.notes?.length,3);
  assert.notEqual(page.version,tail.version);
  assert.equal(new Set([...page.notes!,...tail.notes!].map(n=>n.id)).size,503);
  await sql("update users set password_hash='changed' where id='a'");
  assert.equal((await sql("select * from sky_pauses where user_id='a'")).length,4);
  assert.equal((await sql("select * from sky_pauses where user_id='b'")).length,0);
  assert.ok(await skyAction('a',{action:'pause',agent:'claude',paused:false}));
  assert.equal((await sql("select * from sky_pauses where user_id='a'")).length,3);
});

test('stable cross-project constellations connect eight bright stars at most',async()=>{
  const {layout,tags}=await import('../components/sky/model');
  assert.deepEqual(tags('  Chat_GPT,chatgpt , hand-offs, handoff'),['chatgpt','handoffs']);
  const notes=Array.from({length:1000},(_,i)=>({id:'mem_'+i,created:'',tags:i<999?'Review':'',
    source:'claude',links:i===0?['mem_10']:[],project:'p'+i%2,preview:'Note '+i}));
  const a=layout(notes),b=layout(notes);
  assert.equal(a.points.length,1000);
  assert.equal(a.figures.length,1);
  assert.equal(a.figures[0].members.length,999);
  assert.equal(a.figures[0].edges.length,7);
  assert.deepEqual(a.links,[[0,10]]);
  assert.deepEqual(a.points,b.points);
});

test('workflow tags stay out of topic groups and cached stars survive new topics',async()=>{
  const {topics,layout}=await import('../components/sky/model');
  assert.deepEqual(topics('For_Claude, for-grok, handoff, HANDOFF-result, review-result, PR-32, Review_Requested, UI design, WINDOWS'),['ui-design','windows']);
  const example={id:'first',created:'2026-01-01',tags:'windows',preview:'One',links:[],project:'nexus',source:'claude'};
  const initial=layout([example],new Map(),Date.UTC(2026,1,1));
  const {x,y,mag}=initial.points[0];
  const next=layout([{...example,id:'new',tags:'another'},example],new Map([['first',{x,y}]]),Date.UTC(2026,1,1));
  assert.deepEqual([next.points[1].x,next.points[1].y,next.points[1].mag],[x,y,mag]);
});

test('a universal tag and untagged notes fill the sky without stacking',async()=>{
  const {layout}=await import('../components/sky/model');
  const notes=Array.from({length:2000},(_,i)=>({id:'mem_'+i,created:'',tags:'bulk',
    source:'claude',links:[],project:'test',preview:'Note '+i}));
  const sky=layout(notes);
  assert.equal(sky.groups.get('bulk')?.length,2000);
  const blank=layout(notes.map(n=>({...n,tags:''})));
  const cells=new Set<string>();
  for(const [i,p] of sky.points.entries()){
    assert.equal(p.x,blank.points[i].x);
    assert.equal(p.y,blank.points[i].y);
    assert.ok(Math.hypot(p.x,p.y)<=1);
    cells.add(Math.floor(p.x*10)+','+Math.floor(p.y*10));
    for(let j=0;j<i;j++){
      const q=sky.points[j];
      assert.ok((p.x-q.x)**2+(p.y-q.y)**2>=.024**2);
    }
  }
  assert.ok(cells.size>250);
});

test('specific topics divide a broad group without changing memberships',async()=>{
  const {layout}=await import('../components/sky/model');
  const notes=Array.from({length:300},(_,i)=>({id:'star-'+i,created:'',tags:'topic-'+i%10,
    source:'claude',links:[],project:'test',preview:'Note '+i}));
  const plain=layout(notes);
  const mixed=layout(notes.map(n=>({...n,tags:'brain,'+n.tags})));
  assert.equal(mixed.groups.get('brain')?.length,300);
  assert.equal(mixed.groups.get('topic-1')?.length,30);
  const anchors=new Set<number>();
  for(const [i,p] of mixed.points.entries()){
    assert.deepEqual([p.x,p.y],[plain.points[i].x,plain.points[i].y]);
    anchors.add(p.ax);
  }
  assert.equal(anchors.size,10);
});

test('handoff records track sent, started, done and blocked without a second result copy',async t=>{
  const {saveMemory}=await import('./memory');
  const {listHandoffs}=await import('./handoffs');
  const {skyPage}=await import('./sky');
  t.after(resetLocalDb);
  await sql("insert into users(id,email,password_hash) values('h','h@example.test','x'),('o','o@example.test','x')");
  const request=await saveMemory('h',{content:'Review the sky layout',tags:'for-claude',project:'nexus',source:'manual'});
  assert.ok('id' in request);
  let rows=await listHandoffs('h');
  assert.equal(rows.length,1);
  assert.equal(rows[0].recipient,'claude');
  assert.equal(rows[0].state,'sent');
  assert.ok(rows[0].sent_at);
  assert.equal((await listHandoffs('o')).length,0);
  await saveMemory('h',{content:'Opening id:'+request.id,tags:'handoff-start',project:'nexus',source:'claude'});
  rows=await listHandoffs('h');
  assert.equal(rows[0].state,'started');
  assert.ok(rows[0].started_at);
  await saveMemory('h',{content:'Layout looks stable. id:'+request.id,tags:'handoff-result',project:'nexus',source:'claude'});
  rows=await listHandoffs('h');
  assert.equal(rows[0].state,'done');
  assert.ok(rows[0].done_at);
  const blocked=await saveMemory('h',{content:'Need a decision',tags:'for-chatgpt',project:'nexus'});
  assert.ok('id' in blocked);
  await saveMemory('h',{content:'NX1-layout-check-chatgpt START id:'+blocked.id,tags:'ops',project:'nexus',source:'chatgpt'});
  await saveMemory('h',{content:'NX1-layout-check-chatgpt BLOCKED missing brief id:'+blocked.id,tags:'ops',project:'nexus',source:'chatgpt'});
  const chat=(await listHandoffs('h')).find(row=>row.request_id===blocked.id);
  assert.equal(chat?.state,'blocked');
  assert.ok(chat?.blocked_at);
  const page=await skyPage('h');
  assert.ok('handoffs' in page);
  assert.equal(page.handoffs.length,2);
  assert.equal((await sql("select count(*)::int as n from memory_notes where user_id='h' and tags like '%handoff-result%'"))[0].n,1);
});

test('relay posts only note IDs and skips when the GitHub token is absent',async t=>{
  const {saveMemory}=await import('./memory');
  const {shouldPostRelay}=await import('./relay-handoff');
  const originalFetch=globalThis.fetch;
  t.after(async()=>{
    delete process.env.NEXUS_RELAY_OWNER_ID;
    delete process.env.NEXUS_RELAY_GITHUB_TOKEN;
    globalThis.fetch=originalFetch;
    await resetLocalDb();
  });
  assert.equal(shouldPostRelay('for-chatgpt','manual','chatgpt'),true);
  assert.equal(shouldPostRelay('for-chatgpt','chatgpt','chatgpt'),false);
  assert.equal(shouldPostRelay('for-claude, handoff-result','manual','claude'),false);
  await sql("insert into users(id,email,password_hash) values('owner','relay@example.test','x'),('other','relay-b@example.test','x')");
  process.env.NEXUS_RELAY_OWNER_ID='owner';
  const skipped=await saveMemory('owner',{content:'PING',tags:'for-chatgpt',project:'nexus'});
  assert.ok('id' in skipped);
  const skipRow=await sql<{relay_status:string;status:string}>(
    "select h.relay_status,d.status from handoffs h join relay_handoff_dispatches d on d.memory_id=h.request_id where h.request_id=$1",
    [skipped.id]);
  assert.equal(skipRow[0]?.relay_status,'skipped');
  assert.equal(skipRow[0]?.status,'skipped');
  const calls:{url:string;method:string;body:string;auth:string}[]=[];
  process.env.NEXUS_RELAY_GITHUB_TOKEN='relay-token-not-for-logs';
  globalThis.fetch=async(input,init)=>{
    calls.push({url:String(input),method:String(init?.method||'GET'),body:String(init?.body||''),auth:new Headers(init?.headers).get('authorization')||''});
    return new Response('{}',{status:201});
  };
  const chatgpt=await saveMemory('owner',{content:'Secret request text must stay in NEXUS',tags:'for-chatgpt',project:'nexus'});
  const claude=await saveMemory('owner',{content:'PING',tags:'for-claude',project:'nexus'});
  assert.ok('id' in chatgpt && 'id' in claude);
  await saveMemory('other',{content:'PING',tags:'for-chatgpt',project:'nexus'});
  await saveMemory('owner',{content:'PING',tags:'for-chatgpt',project:'nexus',source:'chatgpt'});
  assert.equal(calls.length,3);
  assert.equal(calls[0].url,'https://api.github.com/repos/JacobSchmidt99/NEXUS-Relay/issues/1/comments');
  assert.equal(calls[0].body,JSON.stringify({body:chatgpt.id}));
  assert.equal(calls[1].url,'https://api.github.com/repos/JacobSchmidt99/NEXUS-Relay/issues/2/comments');
  assert.equal(calls[1].body,JSON.stringify({body:claude.id}));
  assert.equal(calls[2].url,'https://api.github.com/repos/JacobSchmidt99/NEXUS-Relay/pulls/2');
  assert.equal(calls[2].method,'PATCH');
  assert.equal(calls[2].body,JSON.stringify({body:claude.id}));
  assert.ok(calls.every(call=>call.auth==='Bearer relay-token-not-for-logs'));
  assert.ok(!JSON.stringify(calls).includes('Secret request text'));
  const again=await saveMemory('owner',{content:'PING',tags:'for-grok',project:'nexus'});
  assert.ok('id' in again);
  assert.equal(calls.length,3);
});

