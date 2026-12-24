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
async function call(role: keyof typeof keys, name: string, args: object = {}, token: string = keys[role]) {
  const response = await handleDispatch(
    new Request("https://example.invalid/api/dispatch/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  if (response.status === 401) throw Error("Unauthorized");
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

test("bounded Grok reviews use one owner brief and a fresh key per round",async t=>{
  assert.ok(!process.env.DATABASE_URL && !process.env.CURSOR_APP_ID);
  const {skyAction}=await import("./sky");
  const oldFetch=global.fetch;
  const settings:Record<string,string>={
    GROK_REVIEW_CONNECTION_ID:"",DISPATCH_OWNER_ID:"loop", DISPATCH_LIVE:"yes", DISPATCH_ROUTES:"grok>codex-review",
    GROK_HANDOFF_OWNER_ID:"loop", GROK_HANDOFF_WEBHOOK_SECRET:"mock-only",
    GROK_HANDOFF_WEBHOOK_URL:"https://example.invalid/hook",GROK_HANDOFF_PAUSED:"no",
    ...Object.fromEntries(Object.entries(keys).map(([k,v])=>["DISPATCH_"+k.toUpperCase(),v]))
  };
  const original={...process.env};
  Object.assign(process.env,settings);
  t.after(async()=>{
    global.fetch=oldFetch;
    for(const k of Object.keys(settings)){
      if(original[k]===undefined)delete process.env[k];else process.env[k]=original[k];
    }
    await resetLocalDb();
  });
  delete process.env.DISPATCH_GROK;
  const sent:string[]=[];

  let response=200;
  global.fetch=async(url,init)=>{
    assert.equal(url,settings.GROK_HANDOFF_WEBHOOK_URL);
    const data=JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(data).sort(),["memory_id","project_id"]);
    assert.equal(data.project_id,"nexus");
    sent.push(data.memory_id);
    return new Response("",{status:response});
  };
  await sql("insert into users(id,email,password_hash) values('loop','loop@example.invalid','unused'),('other','other@example.invalid','unused')");
  await sql(`insert into memory_notes(id,user_id,body,project) values
    ('brief0001','loop','Review module','nexus'),('brief0002','loop','Second','nexus'),
    ('brief0003','loop','Third','nexus'),('brief0004','loop','Fourth','nexus'),
    ('brief0005','loop','Fifth','nexus'),('another01','other','Other','nexus')`);
  const start=(id:string)=>skyAction('loop',{action:'review',id});
  const current=()=> 'review:'+sent.at(-1);
  const {handleMcp}=await import('./mcp');
  const {createMcpToken,revokeMcpToken}=await import('./brain');
  const grok=await createMcpToken('loop','Grok');
  const twin=await createMcpToken('loop','Grok');
  const other=await createMcpToken('other','Grok');
  async function relay(name:string,args:object={},token=grok.token) {
    const res=await handleMcp(new Request('https://example.invalid/mcp',{
      method:'POST',headers:{authorization:'Bearer '+token},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:name==='list'?'tools/list':'tools/call',params:{name,arguments:args}})
    }));
    if(res.status===401)throw Error('Unauthorized');
    const data=await res.json();
    if(data.error)throw Error(data.error.message);
    return name==='list'?data.result.tools.map((t:{name:string})=>t.name):JSON.parse(data.result.content[0].text);
  }
  assert.equal(await start('brief0001'),false);
  assert.deepEqual(await relay('get_connection_id'),{connection_id:'mcp:'+grok.id});
  process.env.GROK_REVIEW_CONNECTION_ID='mcp:'+grok.id;
  assert.ok((await relay('list')).includes('create_task'));
  assert.ok(!(await relay('list',{},twin.token)).includes('finish_review'));
  const ask=(key=current(),prompt='Check the project')=>relay('create_task',{key,project:'nexus',agent:'codex',prompt});
  const finish=(key=current())=>relay('finish_review',{key,status:'done',summary:'Reviewed, no changes needed.'});
  await call('codex','claim_task');
  assert.equal(await start('another01'),false);
  assert.equal(await skyAction('other',{action:'review',id:'brief0001'}),false);
  await assert.rejects(ask('made-up'),/unavailable/);
  await assert.rejects(call('codex','finish_review',{}),/Forbidden/);
  await Promise.all([start('brief0001'),start('brief0001')]);
  assert.equal(sent.length,1);
  const first=current();
  const request={key:first,agent:'codex',project:'nexus',prompt:'Check the project'};
  await assert.rejects(call('grok','create_task',request),/Unauthorized/);
  await assert.rejects(call('grok','create_task',request,'nxr_'+'0'.repeat(64)),/Unauthorized/);
  await assert.rejects(relay('claim_task',{}),/Unknown tool/);
  await assert.rejects(ask('review:'+'a'.repeat(36)),/unavailable/);
  for(const token of [twin.token,other.token]){
    await assert.rejects(relay('create_task',request,token),/Unknown tool/);
    await assert.rejects(relay('finish_review',{key:first,status:'done',summary:'fake'},token),/Unknown tool/);
  }
  await assert.rejects(relay('create_task',{...request,connection_id:'mcp:'+grok.id}),/Invalid/);
  process.env.GROK_REVIEW_CONNECTION_ID='mcp:'+twin.id;
  await assert.rejects(relay('create_task',request,twin.token),/unavailable/);
  process.env.GROK_REVIEW_CONNECTION_ID='mcp:'+grok.id;
  process.env.DISPATCH_GROK=keys.grok;
  await assert.rejects(call('grok','create_task',request),/Unauthorized/);
  await assert.rejects(ask(),/Unknown tool/);
  delete process.env.DISPATCH_GROK;
  for(let round=1;round<=3;round++){
    const [a,b]=await Promise.all([ask(),ask()]);
    assert.equal(a.id,b.id);
    assert.equal(a.state,'queued');
    const job=await call('codex','claim_task');
    assert.equal(job.id,a.id);
    const result={id:job.id,run:job.run,status:'completed',result:'private output for-grok'};
    assert.equal((await call('codex','submit_result',result)).delivery,'sent');
    await call('codex','submit_result',result);
    assert.equal(sent.length,round+1);
    const [packet]=await sql<{body:string}>('select body from memory_notes where id=$1',[sent.at(-1)]);
    assert.ok(!packet.body.includes('private output'));
    assert.ok(packet.body.includes(current()));
  }
  await assert.rejects(ask(),/Invalid/);
  await assert.rejects(ask(first,'change'),/Invalid/);
  assert.equal((await finish()).state,'done');
  await assert.rejects(finish(),/unavailable/);
  assert.equal(sent.length,4);
  assert.equal((await sql("select id from dispatch_jobs")).length,3);
  await sql("delete from dispatch_limits where bucket='grok-draft'");
  await start('brief0002');
  assert.equal((await finish()).state,'done');
  await assert.rejects(ask(),/unavailable/);
  await start('brief0003');
  await ask();
  const job=await call('codex','claim_task');
  await call('codex','submit_result',{id:job.id,run:job.run,status:'failed',result:'read error'});
  await assert.rejects(ask(),/Invalid/);
  await assert.rejects(finish(),/closed/);
  const summary=await relay('finish_review',{key:current(),status:'blocked',summary:'Read error'});
  assert.equal(summary.state,'blocked');
  assert.equal(await call('codex','claim_task'),null);
  await sql("insert into sky_pauses values('loop','grok')");
  assert.equal(await start('brief0004'),false);
  await sql("delete from sky_pauses where user_id='loop'");
  await start('brief0004');
  await sql("update dispatch_control set seen=now()-interval '10 minutes'");
  assert.equal((await ask()).state,'manual');
  assert.equal(await call('codex','claim_task'),null);
  response=503;
  const failed=await start('brief0005');
  assert.ok(typeof failed==='object' && 'handoff' in failed && failed.handoff?.status==='uncertain');
  await assert.rejects(ask(),/unavailable/);

  response=200;
  await sql("delete from dispatch_limits where bucket='grok-draft'");
  await sql("delete from grok_handoff_budget where user_id='loop'");
  await sql("insert into memory_notes(id,user_id,body,project) values ('brief0006','loop','Six','nexus'),('brief0007','loop','Seven','nexus')");
  await start('brief0006');
  const queued=await ask();
  process.env.DISPATCH_ROUTES='';
  assert.equal(await call('codex','claim_task'),null);
  assert.equal(await start('brief0007'),false);
  process.env.DISPATCH_ROUTES=settings.DISPATCH_ROUTES;
  const run=await call('codex','claim_task');
  assert.equal(run.id,queued.id);
  const before=sent.length;
  await call('owner','cancel_task',{id:run.id});
  await call('codex','submit_result',{id:run.id,run:run.run,status:'completed',result:'Late result'});
  assert.equal(sent.length,before);
  assert.ok(await start('brief0007'));
  await ask();
  const pausedRun=await call('codex','claim_task');assert.ok(pausedRun);
  await call('owner','pause_dispatcher',{mode:'on'});
  await call('codex','submit_result',{id:pausedRun.id,run:pausedRun.run,status:'completed',result:'While paused'});
  assert.equal(sent.length,before+1);

  await call('owner','pause_dispatcher',{mode:'off'});
  await sql("delete from dispatch_limits where bucket='grok-draft'");
  await sql("delete from grok_handoff_budget where user_id='loop'");
  await sql(`insert into memory_notes(id,user_id,body,project) values
    ('brief0008','loop','Eight','nexus'),('brief0009','loop','Nine','nexus'),
    ('brief0010','loop','Ten','nexus'),('brief0011','loop','Eleven','nexus')`);
  assert.ok(await start('brief0008'));
  await sql("update memory_notes set body='Changed' where id='brief0008'");
  await assert.rejects(finish(),/unavailable/);
  await assert.rejects(ask(),/unavailable/);

  assert.ok(await start('brief0009'));
  const pending=await ask();
  await sql("update memory_notes set trashed_at=now() where id='brief0009'");
  await sql("update memory_notes set trashed_at=null where id='brief0009'");
  assert.equal(await call('codex','claim_task'),null);
  await assert.rejects(ask(),/unavailable/);
  assert.equal((await sql("select id from dispatch_jobs where id=$1 and state='cancelled'",[pending.id])).length,1);

  assert.ok(await start('brief0010'));
  await ask();
  await sql("update memory_notes set body='Edited packet' where id=$1",[sent.at(-1)]);
  assert.equal(await call('codex','claim_task'),null);

  assert.ok(await start('brief0011'));
  await sql("update memory_notes set tags='seen' where id='brief0011'");
  await ask();
  const active=await call('codex','claim_task');
  assert.ok(active);
  const count=sent.length;
  await sql("update memory_notes set project='other' where id='brief0011'");
  await call('codex','submit_result',{id:active.id,run:active.run,status:'completed',result:'Keep this result'});
  assert.equal(sent.length,count);
  assert.equal((await sql("select id from dispatch_jobs where id=$1 and state='completed'",[active.id])).length,1);

  await sql("insert into memory_notes(id,user_id,body,project) values ('brief0012','loop','Twelve','nexus')");
  assert.ok(await start('brief0012'));
  await ask();
  const late=await call('codex','claim_task');
  assert.ok(late);
  await sql("update review_steps set created=now()-interval '25 hours' where brief_id='brief0012'");
  await call('codex','submit_result',{id:late.id,run:late.run,status:'completed',result:'Expired review'});
  assert.equal(sent.length,count+1);
  await sql("insert into memory_notes(id,user_id,body,project) values ('brief0013','loop','Thirteen','nexus')");
  assert.ok(await start('brief0013'));
  await assert.rejects(relay('create_task',{...request,key:current()},twin.token),/Unknown tool/);
  await sql("update review_steps set created=now()-interval '16 minutes' where brief_id='brief0013'");
  await assert.rejects(ask(),/unavailable/);
  await assert.rejects(finish(),/unavailable/);

  await sql("delete from dispatch_limits where bucket='grok-draft'");
  await sql("insert into memory_notes(id,user_id,body,project) values ('brief0014','loop','Fourteen','nexus')");
  assert.ok(await start('brief0014'));
  const race=await Promise.allSettled([ask(),finish()]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await sql("select id from dispatch_jobs where request_key=$1",[current()])).length+
    (await sql("select id from memory_notes where body like 'Review done | Brief id:brief0014%'")).length,1);
  await sql("delete from grok_handoff_budget where user_id='loop'");
  await sql("insert into memory_notes(id,user_id,body,project) values ('brief0015','loop','Fifteen','nexus'),('brief0016','loop','Sixteen','nexus')");
  assert.ok(await start('brief0015'));
  assert.equal((await ask()).state,'queued');
  await revokeMcpToken('loop',grok.id);
  assert.equal(await call('codex','claim_task'),null);
  await assert.rejects(relay('list'),/Unauthorized/);
  assert.equal(await start('brief0016'),false);
});
