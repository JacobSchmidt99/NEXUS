const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const dir=path.join(__dirname,'../ui'),html=fs.readFileSync(path.join(dir,'index.html'),'utf8'),js=fs.readFileSync(path.join(dir,'app.js'),'utf8');
class Element{
 constructor(tag='div'){this.tagName=tag;this.children=[];this.value='';this.textContent='';this.hidden=false;this.disabled=false;this.dataset={};this.className='';this.style={setProperty(){}};this.firstChild={textContent:''};const el=this;this.classList={toggle:(name,on)=>{const parts=String(el.className||'').split(/\s+/).filter(Boolean);const has=parts.includes(name);const next=on===undefined?!has:!!on;el.className=(next?(has?parts:parts.concat(name)):parts.filter(part=>part!==name)).join(' ')},add:name=>{el.classList.toggle(name,true)},remove:name=>{el.classList.toggle(name,false)},contains:name=>String(el.className||'').split(/\s+/).includes(name)}}
 get options(){return this.children}
 append(...v){this.children.push(...v)}
 replaceChildren(...v){this.children=[...v]}
 setAttribute(){} addEventListener(){} focus(){} scrollIntoView(){}
 querySelectorAll(){return []} getContext(){return {setTransform(){}}}
}
const ids={};for(const m of html.matchAll(/id="([^"]+)"/g)){assert(!ids[m[1]],'duplicate ID');ids[m[1]]=new Element();}
for(const m of js.matchAll(/\$\('([^']+)'\)/g))assert(ids[m[1]],'missing ID '+m[1]);
const nav=[];
const project='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',now='2026-12-16T04:50:00Z', tasks=[],notes=[],proposals=[],calls=[],turns=[],collabRuns=[];
let stopShown=false;
function sseFrame(event,data){return 'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n'}
function streamResponse(data){
  const frames=[];
  if(data.target==='all'){
    const fan='11111111-1111-1111-1111-111111111111';
    const task={id:'abababab-abab-abab-abab-abababababab',status:'queued',objective:data.prompt,title:data.prompt.slice(0,116),assignee:'Claude',created_at:now,submissions:[]};
    const chatTurn={id:'dddddddd-dddd-dddd-dddd-dddddddddddd',prompt:data.prompt,response:'gpt reply',provider:'chatgpt',model:'gpt-test',usage:{input_tokens:3,output_tokens:2,estimated_usd:'0',billing:'chatgpt_plan',fanout:fan,task_id:task.id},created_at:now};
    const grokTurn={id:'ffffffff-ffff-ffff-ffff-ffffffffffff',prompt:data.prompt,response:'grok reply',provider:'xai',model:'grok-4.7',usage:{input_tokens:4,output_tokens:2,estimated_usd:'0.0100',billing:'byok',fanout:fan,task_id:task.id},created_at:now};
    turns.splice(0,turns.length,chatTurn,grokTurn);tasks.push(task);
    frames.push(sseFrame('ready',{providers:[{provider:'chatgpt',model:'gpt-test'},{provider:'xai',model:'grok-4.7'}],fanout:fan,task}),sseFrame('delta',{provider:'chatgpt',text:'gpt '}),sseFrame('delta',{provider:'xai',text:'grok '}),sseFrame('delta',{provider:'chatgpt',text:'reply'}),sseFrame('error',{provider:'openai',detail:'Daily API spend cap reached.',status:402}),sseFrame('done',{provider:'chatgpt',turn:chatTurn}),sseFrame('done',{provider:'xai',turn:grokTurn}),sseFrame('end',{errors:[{provider:'openai',detail:'Daily API spend cap reached.'}]}));
  }else{
    const turn={id:'dddddddd-dddd-dddd-dddd-dddddddddddd',prompt:data.prompt,response:'model reply',provider:data.target||'chatgpt',model:'gpt-test',usage:{input_tokens:3,output_tokens:2,estimated_usd:'0',billing:'chatgpt_plan'},created_at:now};
    turns.splice(0,turns.length,turn);
    frames.push(sseFrame('ready',{providers:[{provider:turn.provider,model:'gpt-test'}],fanout:null,task:null}),sseFrame('delta',{provider:turn.provider,text:'model '}),sseFrame('delta',{provider:turn.provider,text:'reply'}),sseFrame('done',{provider:turn.provider,turn}),sseFrame('end',{errors:[]}));
  }
  let index=0;
  return {ok:true,status:200,headers:{get(name){return String(name).toLowerCase()==='content-type'?'text/event-stream':null}},body:{getReader(){return {async read(){if(index>=frames.length)return {done:true,value:undefined};return {done:false,value:frames[index++]}}}}}};
}
let providerState={active:{provider:'mcp',model:null},available:['mcp'],ready:true,disconnected:true,official_issuer:true,authorize_host:'auth.openai.com',manage_usage_url:'https://chatgpt.com/#settings',chatgpt:{registered:false,connected:false,email:null,plan_usage_enabled:false,sharing:false,models:[]},byok:{xai:{configured:false},openai:{configured:false}},models:{chatgpt:[],xai:[{slug:'grok-4.7',display_name:'grok-4.7'}],openai:[]},models_error:{chatgpt:null,xai:null,openai:null},usage:{daily_usd:'0',monthly_usd:'0',daily_cap_usd:'1.00',daily_input_tokens:0,daily_output_tokens:0,monthly_input_tokens:0,monthly_output_tokens:0,plan_daily_input_tokens:0,plan_daily_output_tokens:0},max_output_tokens:1024,revocation_confirmed:true};
const fetch=async (url,opts={})=>{const method=opts.method||'GET',data=opts.body?JSON.parse(opts.body):null;calls.push({url,method,data,headers:opts.headers||{}});let out;
 if(url==='/auth/me')out={id:'user',email:'owner@example.com',csrf_token:'csrf-test'};
 else if(url==='/api/health')out={status:'ok'};
 else if(url==='/api/mcp-tokens')out=[];
 else if(url==='/api/secrets')out=[];
 else if(url==='/api/providers'||url.startsWith('/api/providers?'))out=providerState;
 else if(url==='/api/hub')out={live_count:0,providers:[],prompt_queue:{id:'mcp',label:'Claude',role:'Prompt Queue / MCP',live:false,detail:'Queues markdown prompts for Claude. Not a live model connection.'},cap_usd:'1.00'};
 else if(url==='/api/auth/chatgpt/start')out={authorize_url:'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client'};
 else if(url==='/api/auth/chatgpt/disconnect')out=providerState;
 else if(url==='/api/providers/byok')out=providerState;
 else if(url==='/api/providers/active'){providerState={...providerState,active:{provider:data.provider,model:data.model}};out=providerState}
 else if(url==='/api/projects')out=[{id:project,name:'NEXUS Development'}];
 else if(url.endsWith('/history'))out={notes,sessions:[]};
 else if(url.endsWith('/handoffs'))out=[];
 else if(url.endsWith('/proposals'))out=proposals;
 else if(url.endsWith('/collab')&&method==='POST'){
  const self=data.target!=='all';
  const provider=self?(data.target||'chatgpt'):'chatgpt';
  out={id:data.id,prompt:data.prompt,include_notes:!!data.include_notes,status:'completed',self_critique:self,synthesizer:{provider,model:'gpt-test'},synthesis:self?'final alone':'final together',task_id:self?null:'abababab-abab-abab-abab-abababababab',task_error:null,error:null,created_at:now,rounds:[
    {round:1,role:'draft',label:'Round 1 — Drafts',outputs:[
      {provider:'chatgpt',model:'gpt-test',status:'ok',body:self?'solo draft':'gpt draft',error:null,usage:{input_tokens:1,output_tokens:1,estimated_usd:'0',billing:'chatgpt_plan'},card_label:(self?'Draft':'Draft')+' · ChatGPT plan · gpt-test'},
      ...(self?[]:[{provider:'xai',model:'grok-4.7',status:'error',body:null,error:'Daily API spend cap reached.',usage:{},card_label:'Draft · xAI · grok-4.7'}])
    ]},
    {round:2,role:'critique',label:self?'Round 2 — Self-critique':'Round 2 — Critiques',outputs:[
      {provider:'chatgpt',model:'gpt-test',status:'ok',body:self?'solo critique':'gpt critique',error:null,usage:{input_tokens:2,output_tokens:2,estimated_usd:'0',billing:'chatgpt_plan'},card_label:(self?'Self-critique':'Critique')+' · ChatGPT plan · gpt-test'}
    ]},
    {round:3,role:'synthesis',label:'Final synthesis',outputs:[
      {provider,model:'gpt-test',status:'ok',body:self?'final alone':'final together',error:null,usage:{input_tokens:3,output_tokens:3,estimated_usd:'0',billing:'chatgpt_plan'},card_label:'Final synthesis · ChatGPT plan · gpt-test'}
    ]}
  ]};
  collabRuns.unshift(out);
 }
 else if(url.endsWith('/collab'))out=collabRuns;
 else if(url.includes('/collab/')&&url.endsWith('/cancel'))out={id:data&&data.id,status:'cancelled',prompt:'',include_notes:false,self_critique:false,synthesizer:null,synthesis:null,task_id:null,task_error:null,error:null,rounds:[],created_at:now};
 else if(url.includes('/collab/')&&url.endsWith('/propose')){proposals.push({id:'99999999-9999-9999-9999-999999999999',status:'pending',source:'NEXUS collaboration synthesis',body:'final alone',created_at:now});out=proposals.at(-1)}
 else if(url.endsWith('/propose')){proposals.push({id:'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',status:'pending',source:'NEXUS chat',body:'model reply',created_at:now});out=proposals.at(-1)}
 else if(url.endsWith('/chat/stream')&&method==='POST'){if(ids['stop-stream'].hidden===false&&ids['task-create'].hidden===true)stopShown=true;return streamResponse(data)}
 else if(url.endsWith('/chat')&&method==='POST'&&data.target==='all'){
  const fan='11111111-1111-1111-1111-111111111111';
  const task={id:'abababab-abab-abab-abab-abababababab',status:'queued',objective:data.prompt,title:data.prompt.slice(0,116),assignee:'Claude',created_at:now,submissions:[]};
  out={turns:[
    {id:'dddddddd-dddd-dddd-dddd-dddddddddddd',prompt:data.prompt,response:'gpt reply',provider:'chatgpt',model:'gpt-test',usage:{input_tokens:3,output_tokens:2,estimated_usd:'0',billing:'chatgpt_plan',fanout:fan,task_id:'abababab-abab-abab-abab-abababababab'},created_at:now},
    {id:'ffffffff-ffff-ffff-ffff-ffffffffffff',prompt:data.prompt,response:'grok reply',provider:'xai',model:'grok-4.7',usage:{input_tokens:4,output_tokens:2,estimated_usd:'0.0100',billing:'byok',fanout:fan,task_id:'abababab-abab-abab-abab-abababababab'},created_at:now}
  ],task,errors:[{provider:'openai',detail:'Daily API spend cap reached.'}]};
  turns.splice(0,turns.length,...out.turns);tasks.push(task);
 }
 else if(url.endsWith('/chat')&&method==='POST'){out={id:'dddddddd-dddd-dddd-dddd-dddddddddddd',prompt:data.prompt,response:'model reply',provider:data.target||'chatgpt',model:'gpt-test',usage:{input_tokens:3,output_tokens:2,estimated_usd:'0',billing:'chatgpt_plan'},created_at:now};turns.splice(0,turns.length,out)}
 else if(url.endsWith('/chat'))out=turns;
 else if(url.endsWith('/tasks')&&method==='POST'){out={id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',status:'queued',created_at:now,submissions:[],...data};tasks.push(out)}
 else if(url.endsWith('/tasks'))out=tasks;
 else if(url.includes('/tasks/')&&url.endsWith('/review')){tasks[0].status='accepted';tasks[0].submissions[0].status='accepted';if(data.remember)notes.push({body:'remembered result',created_at:now});out=tasks[0]}
 else throw Error('unexpected route '+url);
 return {ok:true,json:async()=>JSON.parse(JSON.stringify(out))};
};
const ctx={document:{getElementById:id=>ids[id],createElement:tag=>new Element(tag),querySelectorAll:()=>nav,querySelector:()=>null,addEventListener(){},hidden:false},fetch,navigator:{clipboard:{writeText:async()=>{}}},window:{confirm:()=>true},localStorage:{getItem:()=>null,setItem(){}},location:{search:'',pathname:'/',assign(url){this.assigned=url}},history:{replaceState(){}},URL,URLSearchParams,AbortController,TextDecoder,matchMedia:()=>({matches:false,addEventListener(){}}),ResizeObserver:class{observe(){}},requestAnimationFrame:()=>1,cancelAnimationFrame(){},setInterval(){},clearInterval(){},devicePixelRatio:1,console};
vm.createContext(ctx);vm.runInContext(js,ctx);
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function find(root,text){if(root.textContent===text)return root;for(const child of root.children){const f=find(child,text);if(f)return f}}
function boot(fetchImpl,search=''){
 const local={};for(const m of html.matchAll(/id="([^"]+)"/g))local[m[1]]=new Element();
 const context={document:{getElementById:id=>local[id],createElement:tag=>new Element(tag),querySelectorAll:()=>[],querySelector:()=>null,addEventListener(){},hidden:false},fetch:fetchImpl,navigator:{clipboard:{writeText:async()=>{}}},window:{confirm:()=>true},localStorage:{getItem:()=>null,setItem(){}},location:{search:search||'',pathname:'/',assign(){}},history:{replaceState(){}},URL,URLSearchParams,AbortController,TextDecoder,matchMedia:()=>({matches:false,addEventListener(){}}),ResizeObserver:class{observe(){}},requestAnimationFrame:()=>1,cancelAnimationFrame(){},setInterval(){},clearInterval(){},devicePixelRatio:1,console};
 vm.createContext(context);vm.runInContext(js,context);
 return {ids:local,flush:()=>new Promise(resolve=>setImmediate(resolve))};
}
(async()=>{
 await flush();assert.strictEqual(ids.begin.disabled,false);
 assert.equal(ids['stop-stream'].hidden,true);
 const connections=html.slice(html.indexOf('>AI connections<'),html.indexOf('Sign in with ChatGPT'));
 assert(connections.includes('id="active-provider"'),'Active provider belongs in AI connections');
 const keys=html.slice(html.indexOf('API keys (optional)'),html.indexOf('>Appearance<'));
 assert(!keys.includes('active-provider'),'Active provider is not buried in API keys');
 assert(keys.includes('id="api-key"'),'A single API key paste box is present');
 assert(!keys.includes('id="xai-key"')&&!keys.includes('id="openai-key"'),'Per-provider key inputs are gone');
 assert(html.includes('<option value="all">All connected</option>'),'Chat Send to uses All connected');
 assert(html.includes('id="chat-bg-toggle"')&&html.includes('id="chat-ink"')&&html.includes('id="chat-core"')&&html.includes('id="chat-look-toggle"')&&html.includes('id="chat-look-panel"'),'Chat look controls and cosmic canvas are present');
 assert(!html.slice(html.indexOf('workspace-header'),html.indexOf('id="empty"')).includes('chat-bg-toggle'),'Chat appearance controls are not in the header');
 assert(html.includes('Crisp White')&&html.includes('Matrix Mint')&&html.includes('Ice Cyan')&&html.includes('Soft Amber'),'Chat text presets are labeled');
 assert(html.includes('id="stop-stream"'));
 assert.equal(ids['llm-target'].value,'mcp');
 assert.equal(ids['active-provider'].value,'mcp');
 ids.begin.onclick();await flush();
 ids['task-objective'].value='Review NEXUS and suggest a next step';
 await ids['task-form'].onsubmit({preventDefault(){}});
 assert.equal(tasks.length,1);assert.equal(tasks[0].title,'Review NEXUS and suggest a next step');
 assert.equal(tasks[0].objective,'Review NEXUS and suggest a next step');
 assert.equal(tasks[0].assignee,'Claude');
 assert.equal(ids['recent-chats'].children.length,1);
 assert.equal(ids.tasks.children[0].hidden,false);
 await ids['nav-chat'].onclick();await flush();
 assert.equal(ids.tasks.children[0].hidden,true);
 assert.equal(calls.filter(x=>x.method==='POST').length,1,'New chat must not create another project or task');
 const queued=calls.find(x=>x.method==='POST');
 assert.equal(queued.headers['X-CSRF-Token'],'csrf-test');
 assert.equal(queued.headers['X-Nexus-Client'],'nexus-local');
 assert.equal(ids['account-email'].textContent,'owner@example.com');
 assert.equal(ids['auth-gate'].hidden,true);
 assert.equal(ids['app-shell'].hidden,false);
 ids['recent-chats'].children[0].onclick();await flush();
 assert.equal(ids.tasks.children[0].hidden,false);
 tasks[0].status='submitted';tasks[0].submissions=[{id:'cccccccc-cccc-cccc-cccc-cccccccccccc',body:'recommendation',status:'pending',source:'Claude',created_at:now}];
 await ids['refresh-all'].onclick();await flush();
 const approve=find(ids.tasks,'Accept & remember');assert(approve,'expected accept and remember button');await approve.onclick();await flush();
 assert.equal(tasks[0].status,'accepted');assert.equal(notes.length,1);
 assert(calls.some(x=>x.data?.remember===true));
 ids['nav-settings'].onclick();assert.equal(ids.setup.hidden,false);ids.continue.onclick();await flush();assert.equal(ids['tools-view'].hidden,false);ids['advanced-memory'].onclick();assert.equal(ids['memory-view'].hidden,false);
 assert.equal(ids['chat-view'].hidden,true);
 ids['advanced-back'].onclick();assert.equal(ids['tools-view'].hidden,false);ids['nav-home'].onclick();assert.equal(ids.hub.hidden,false);assert.equal(ids['hub-agents'].children.length,4);assert.equal(ids.usage.children.length,3);assert(ids.counts.textContent.includes('$0.0000'));assert(ids.counts.textContent.includes('$1.00'));assert(ids.counts.textContent.includes('API '));assert.equal(ids['live-count'].textContent,'0 live');assert(find(ids['live-chart'],'No live models connected.'));assert(find(ids['prompt-queue'],'Prompt Queue / MCP'));assert(!find(ids['live-chart'],'Claude'));assert(find(ids['usage-chart'],'No connected models yet.'));assert(!find(ids['usage-chart'],'0 in / 0 out'));assert(html.includes('>Continue with ChatGPT</button>'));assert(html.includes('https://chatgpt.com/#settings'));assert(html.includes('Using ChatGPT plan'));assert.equal(ids['chatgpt-plan-badge'].hidden,true);
 assert.equal(ids.motion.textContent,'On');ids.motion.onclick();assert.equal(ids.motion.textContent,'Off');ids.motion.onclick();assert.equal(ids.motion.textContent,'On');
 assert.equal(ids['settings-email'].textContent,'owner@example.com');
 ids['api-key'].value='xai-test-key-value-123';
 ids['api-key'].oninput();
 assert.equal(ids['api-key-detect'].textContent,'xAI');
 await ids['api-key-form'].onsubmit({preventDefault(){}});
 await flush();
 assert(calls.some(x=>x.url==='/api/providers/byok'&&x.method==='POST'&&x.data.api_key==='xai-test-key-value-123'&&!x.data.provider),'Single paste box posts the key for server-side detection');
 assert.equal(ids['account-email'].textContent,'owner@example.com');
 await ids['chatgpt-connect'].onclick();await flush();assert.equal(ctx.location.assigned,'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client');
 providerState={...providerState,active:{provider:'chatgpt',model:'gpt-test'},available:['chatgpt','mcp'],ready:true,disconnected:false,chatgpt:{registered:true,connected:true,email:'owner@example.com',plan_usage_enabled:true,sharing:true,models:[{slug:'gpt-test',display_name:'GPT Test'}]},models:{...providerState.models,chatgpt:[{slug:'gpt-test',display_name:'GPT Test'}]}};
 ctx.applyProviderStatus(providerState);
 assert.equal(ids['live-count'].textContent,'1 live');assert(find(ids['live-chart'],'ChatGPT plan'));assert(!find(ids['live-chart'],'Claude'));assert(find(ids['usage-chart'],'No requests yet'));assert(!find(ids['usage-chart'],'$0.0000'));
 assert.equal(ids['chatgpt-plan-badge'].hidden,false);assert(ids['chatgpt-status'].textContent.includes('owner@example.com'));assert(ids['composer-mode'].textContent.includes('ChatGPT plan'));
 ids['include-memory'].checked=true;ids['task-objective'].value='Hello model';await ids['task-form'].onsubmit({preventDefault(){}});await flush();
 assert(calls.some(x=>x.url.endsWith('/chat/stream')&&x.method==='POST'&&x.data.include_notes===true&&x.data.prompt==='Hello model'&&x.data.target==='chatgpt'&&x.headers.Accept==='text/event-stream'&&x.headers['X-CSRF-Token']==='csrf-test'));
 assert.equal(stopShown,true,'Stop is available while a reply is streaming');
 assert.equal(ids['llm-target'].value,'chatgpt');
 assert.equal(ids['active-provider'].value,'chatgpt');
 assert.deepEqual(ids['llm-target'].children.map(option=>option.value),['all','chatgpt','mcp']);
 assert.equal(ids['llm-target'].children[0].textContent,'All connected');
 assert.equal(tasks.length,1,'A connected prompt must not also queue an MCP task');
 const propose=find(ids['chat-log'],'Propose memory note');assert(propose);await propose.onclick();await flush();
 assert(calls.some(x=>x.url.endsWith('/propose')&&x.method==='POST'));
 const taskPosts=()=>calls.filter(x=>x.url.endsWith('/tasks')&&x.method==='POST').length;
 const beforeFanout=taskPosts();
 providerState={...providerState,active:{provider:'all',model:null},available:['chatgpt','xai','mcp'],ready:true,disconnected:false,byok:{...providerState.byok,xai:{configured:true}}};
 ctx.applyProviderStatus(providerState);
 assert.equal(ids['llm-target'].value,'all');
 assert.equal(ids['active-provider'].value,'all');
 assert.deepEqual(ids['llm-target'].children.map(option=>option.value),['all','chatgpt','xai','mcp']);
 assert(ids['composer-mode'].textContent.includes('All connected'));
 assert(ids['composer-mode'].textContent.includes('ChatGPT'));
 assert(ids['composer-mode'].textContent.includes('Grok'));
 assert(find(ids['hub-agents'],'Included in All LLMs'));
 assert(find(ids['hub-agents'],'Queued with All LLMs'));
 assert(find(ids['hub-agents'],'Prompt Queue / MCP'));
 assert.equal(ids['live-count'].textContent,'2 live');
 assert(find(ids['connected-keys'],'xAI Grok'));
 assert(find(ids['connected-keys'],'Connected'));
 assert(find(ids['live-chart'],'xAI Grok'));
 assert(!find(ids['live-chart'],'OpenAI API'));
 assert.equal(ids['composer-model'].hidden,true);
 ids['task-objective'].value='Ask everyone';
 await ids['task-form'].onsubmit({preventDefault(){}});
 await flush();
 assert.equal(taskPosts(),beforeFanout,'All LLMs must queue Claude on the server, not with a second task post');
 const chatPosts=calls.filter(x=>x.url.endsWith('/chat/stream')&&x.method==='POST');
 const fanout=chatPosts[chatPosts.length-1];
 assert.equal(fanout.data.target,'all');
 assert.equal(fanout.data.prompt,'Ask everyone');
 assert.equal(fanout.data.model,null);
 const group=ids['chat-log'].children[0];
 assert.equal(group.children.filter(node=>node.className==='task-user').length,1);
 assert.equal(group.children.find(node=>node.className==='task-user').textContent,'Ask everyone');
 assert(find(ids['chat-log'],'ChatGPT plan · gpt-test'));
 assert(find(ids['chat-log'],'gpt reply'));
 assert(find(ids['chat-log'],'xAI · grok-4.7'));
 assert(find(ids['chat-log'],'grok reply'));
 assert(ids['task-status'].textContent.includes('Claude queued'));
 assert(ids['task-status'].textContent.includes('OpenAI'));
 assert(ids['task-status'].textContent.includes('Daily API spend cap reached.'));
 const queuedCard=ids.tasks.children.find(node=>node.dataset&&node.dataset.taskId==='abababab-abab-abab-abab-abababababab');
 assert(queuedCard,'Claude queue card stays in the chat stream');
 assert.equal(queuedCard.hidden,false);
 assert.equal(queuedCard.children.some(node=>node.className==='task-user'),false);
 assert(find(queuedCard,'Claude can retrieve this assignment in its own desktop app.'));
 ctx.beginLiveCards('Live hello',[{provider:'chatgpt',model:'gpt-test'}]);
 ctx.appendLiveDelta('chatgpt','Hi');
 assert(find(ids['chat-log'],'Hi'));
 function findClass(root,cls){if(String(root.className||'').split(/\s+/).includes(cls))return root;for(const child of root.children||[]){const found=findClass(child,cls);if(found)return found}}
 const cursor=findClass(ids['chat-log'],'stream-cursor');
 assert(cursor,'live replies show a cursor');
 assert.equal(cursor.hidden,false);
 const parsed=ctx.parseSseBlock('event: delta\ndata: {"provider":"chatgpt","text":"Hi"}\n');
 assert.equal(parsed.event,'delta');
 assert.equal(parsed.data.text,'Hi');
 let aborted=false;
 ctx.bindStream({abort(){aborted=true}});
 ids['stop-stream'].onclick();
 assert.strictEqual(aborted,true);
 ids['active-provider'].value='xai';
 await ids['active-provider'].onchange();
 await flush();
 assert.equal(ids['llm-target'].value,'xai');
 assert.equal(ids['active-provider'].value,'xai');
 assert(calls.some(x=>x.url==='/api/providers/active'&&x.data.provider==='xai'));
 ids['llm-target'].value='chatgpt';
 await ids['llm-target'].onchange();
 await flush();
 assert.equal(ids['active-provider'].value,'chatgpt');
 assert.equal(ids['llm-target'].value,'chatgpt');
 assert(ids['composer-mode'].textContent.includes('ChatGPT plan'));
 console.log('Mock DOM: new chat, history selection, MCP task queue, result review, memory approval, settings navigation, ChatGPT sign-in, live reply, single-LLM selection, All-LLMs fan-out, streaming cursor, and honest usage display passed.');
 const grantedCalls=[];
 let granted={active:{provider:'mcp',model:null},available:['chatgpt','mcp'],ready:true,disconnected:true,official_issuer:true,authorize_host:'auth.openai.com',manage_usage_url:'https://chatgpt.com/#settings',chatgpt:{registered:true,connected:true,email:'owner@example.com',plan_usage_enabled:true,sharing:true,models:[{slug:'gpt-test',display_name:'GPT'}]},byok:{xai:{configured:false},openai:{configured:false}},models:{chatgpt:[{slug:'gpt-test',display_name:'GPT'}],xai:[{slug:'grok-4.7',display_name:'grok-4.7'}],openai:[]},models_error:{chatgpt:null,xai:null,openai:null},usage:{daily_usd:'0',monthly_usd:'0',daily_cap_usd:'1.00',daily_input_tokens:0,daily_output_tokens:0,monthly_input_tokens:0,monthly_output_tokens:0,plan_daily_input_tokens:0,plan_daily_output_tokens:0},max_output_tokens:1024};
 const connected=boot(async (url,opts={})=>{
  const method=opts.method||'GET',data=opts.body?JSON.parse(opts.body):null;
  grantedCalls.push({url,method,data});
  const json=body=>({ok:true,json:async()=>JSON.parse(JSON.stringify(body))});
  if(url==='/auth/me')return json({id:'user',email:'owner@example.com',csrf_token:'csrf-test'});
  if(url==='/api/health')return json({status:'ok'});
  if(url==='/api/providers/active'){granted={...granted,active:{provider:data.provider,model:data.model},ready:true,disconnected:false};return json(granted)}
  if(url==='/api/providers'||url.startsWith('/api/providers?'))return json(granted);
  if(url==='/api/projects')return json([]);
  if(url.endsWith('/history'))return json({notes:[],sessions:[]});
  if(url.endsWith('/handoffs')||url.endsWith('/proposals')||url.endsWith('/collab')||url.endsWith('/tasks')||url.endsWith('/chat'))return json([]);
  throw Error('unexpected connected route '+url);
 },'?chatgpt=connected');
 await connected.flush();await connected.flush();
 assert(grantedCalls.some(x=>x.url==='/api/providers/active'&&x.data.provider==='chatgpt'),'a granted plan selects ChatGPT');
 assert.equal(connected.ids['active-provider'].value,'chatgpt');
 assert.equal(connected.ids['llm-target'].value,'chatgpt');
 assert(connected.ids.notice.textContent.includes('Signed in with ChatGPT'));
 console.log('Mock DOM: ChatGPT plan grant selects the provider passed.');
 assert.equal(ids['collab-run'].disabled,false);
 const collabChatPosts=()=>calls.filter(x=>x.url.endsWith('/chat')&&x.method==='POST').length;
 const beforeCollab=collabChatPosts();
 ids['include-memory'].checked=true;
 ids['task-objective'].value='Compare two approaches';
 await ids['collab-run'].onclick();
 await flush();
 assert.equal(collabChatPosts(),beforeCollab,'Collaborate must not post a normal chat');
 const collabPost=calls.filter(x=>x.url.endsWith('/collab')&&x.method==='POST').at(-1);
 assert.equal(collabPost.data.target,'chatgpt');
 assert.equal(collabPost.data.prompt,'Compare two approaches');
 assert.equal(collabPost.data.include_notes,true);
 assert.equal(collabPost.data.model,null);
 assert(find(ids['collab-panel'],'Round 1 — Drafts'));
 assert(find(ids['collab-panel'],'Round 2 — Self-critique'));
 assert(find(ids['collab-panel'],'solo draft'));
 assert(find(ids['collab-panel'],'solo critique'));
 assert(find(ids['collab-panel'],'Final synthesis · ChatGPT plan · gpt-test'));
 assert(find(ids['collab-panel'],'final alone'));
 assert(ids['task-status'].textContent.includes('Final synthesis by ChatGPT plan · gpt-test'));
 const proposeSynthesis=find(ids['collab-panel'],'Propose memory from synthesis');
 assert(proposeSynthesis);
 await proposeSynthesis.onclick();
 await flush();
 assert(calls.some(x=>x.url.includes('/collab/')&&x.url.endsWith('/propose')&&x.method==='POST'));
 providerState={...providerState,active:{provider:'all',model:null},available:['chatgpt','xai','mcp'],ready:true,disconnected:false,byok:{...providerState.byok,xai:{configured:true}}};
 ctx.applyProviderStatus(providerState);
 ids['task-objective'].value='Ask the group';
 await ids['collab-run'].onclick();
 await flush();
 const groupPost=calls.filter(x=>x.url.endsWith('/collab')&&x.method==='POST').at(-1);
 assert.equal(groupPost.data.target,'all');
 assert.equal(groupPost.data.model,null);
 assert(find(ids['collab-panel'],'Round 2 — Critiques'));
 assert(find(ids['collab-panel'],'gpt draft'));
 assert(find(ids['collab-panel'],'Daily API spend cap reached.'));
 assert(find(ids['collab-panel'],'Claude queued separately. It does not join the live rounds.'));
 assert(ids['task-status'].textContent.includes('Claude was queued separately.'));
 console.log('Mock DOM: new chat, history selection, MCP task queue, result review, memory approval, settings navigation, ChatGPT sign-in, live reply, single-LLM selection, All-LLMs fan-out, collaboration, and honest usage display passed.');
 const signedOut=boot(async url=>{
  if(url==='/auth/me')return {ok:false,status:401,json:async()=>({detail:'Sign in required.'})};
  throw Error('unexpected signed-out route '+url);
 });
 await signedOut.flush();
 assert.equal(signedOut.ids['auth-gate'].hidden,false);
 assert.equal(signedOut.ids['app-shell'].hidden,true);
 assert.equal(signedOut.ids.begin.disabled,true);
 signedOut.ids['auth-toggle'].onclick();
 assert.equal(signedOut.ids['auth-submit'].textContent,'Create account');
 signedOut.ids['auth-toggle'].onclick();
 assert.equal(signedOut.ids['auth-submit'].textContent,'Sign in');
 console.log('Mock DOM: signed-out gate and create-account toggle passed.');
})().catch(e=>{console.error(e);process.exit(1)});
