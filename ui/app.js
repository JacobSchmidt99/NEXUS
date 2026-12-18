const $=id=>document.getElementById(id);let current=null,projects=[],ready=false,busy=false,taskFilter="all",taskRows=[],creatingContext=false,csrfToken='',authMode='login';const names=['ChatGPT','Claude','Grok'];
function authHeaders(json){const headers={'X-Nexus-Client':'nexus-local'};if(json)headers['Content-Type']='application/json';if(csrfToken)headers['X-CSRF-Token']=csrfToken;return headers}
async function api(path,body){const opts={credentials:'same-origin',headers:authHeaders(body!==undefined)};if(body!==undefined){opts.method='POST';opts.body=JSON.stringify(body)}const r=await fetch('/api'+path,opts);const data=await r.json().catch(()=>({}));if(r.status===401){showSignedOut();throw Error(typeof data.detail==='string'?data.detail:'Sign in required.')}if(!r.ok)throw Error(typeof data.detail==='string'?data.detail:'Request failed');return data}
async function authCall(path,body){const opts={credentials:'same-origin',headers:authHeaders(body!==undefined)};if(body!==undefined){opts.method='POST';opts.body=JSON.stringify(body)}const r=await fetch('/auth'+path,opts);const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(typeof data.detail==='string'?data.detail:(r.status===401?'Sign in required.':'Request failed'));return data}
function showSignedOut(){ready=false;csrfToken='';current=null;projects=[];$('begin').disabled=true;$('nav-chat').disabled=true;$('auth-gate').hidden=false;$('app-shell').hidden=true;$('account').hidden=true;$('auth-password').value='';$('mcp-token-once').value='';$('mcp-token-once').hidden=true;$('secret-value').value=''}
function showSignedIn(me){csrfToken=me.csrf_token||csrfToken;$('auth-gate').hidden=true;$('app-shell').hidden=false;$('account').hidden=false;$('account-email').textContent=me.email;$('settings-email').textContent=me.email;if(!$('hub').hidden)resizeCore()}
function renderTokens(rows){const root=$('mcp-tokens');root.replaceChildren();if(!rows.length){root.append(el('small','No remote tokens yet.'));return}for(const token of rows){const row=el('div','','entry');const label=el('div','');label.append(el('strong',token.name),el('small',token.revoked_at?'Revoked':'Active'));row.append(label);if(!token.revoked_at){const button=el('button','Revoke','quiet');button.type='button';button.onclick=async()=>{try{await api('/mcp-tokens/'+token.id+'/revoke',{});$('mcp-token-once').value='';$('mcp-token-once').hidden=true;await loadSecurity()}catch(e){notice(e.message)}};row.append(button)}root.append(row)}}
const secretLabels={openai_api_key:'OpenAI API key',xai_api_key:'xAI API key',chatgpt_oauth:'ChatGPT OAuth token'};
function renderSecrets(rows){const root=$('secret-list');root.replaceChildren();for(const item of rows){const row=el('div','','entry');row.append(el('strong',secretLabels[item.kind]||item.kind),el('small',item.configured?'Saved, encrypted':'Not saved'));root.append(row)}}
async function loadSecurity(){const [tokens,secrets]=await Promise.all([api('/mcp-tokens'),api('/secrets')]);renderTokens(tokens);renderSecrets(secrets)}
function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e}
function entry(parent,title,text){const e=el('div','','entry');e.append(el('strong',title),el('div',text));parent.append(e)}
function message(t){$('message').textContent=t}function notice(t){$('notice').textContent=t}
function show(id){for(const p of ['hub','setup','workspace'])$(p).hidden=p!==id;
  $('page-title').textContent=id==='hub'?'Home':id==='setup'?'Settings':'Chat';
  for(const [button,target] of [['nav-home','hub'],['nav-chat','workspace'],['nav-settings','setup']])$(button).classList.toggle('active',target===id);
  if(id==='hub')resizeCore();else syncMotion();
  if(id==='workspace'&&current)refreshActivity(true).catch(e=>notice(e.message));
  if(id==='setup'&&csrfToken)loadSecurity().catch(e=>notice(e.message));}
let providers=null,authMessage='',collabBusy=false,activeCollabId=null;
function money4(v){const n=Number(v);return '$'+(Number.isFinite(n)?n.toFixed(4):'0.0000')}
function money2(v){const n=Number(v);return '$'+(Number.isFinite(n)?n.toFixed(2):'0.00')}
function selectedTarget(){return providers&&providers.active&&providers.active.provider||'mcp'}
function liveProvider(){const name=selectedTarget();return name==='chatgpt'||name==='xai'||name==='openai'?name:null}
function readyTargets(){
  if(providers&&Array.isArray(providers.available))return providers.available;
  const found=[],chat=providers&&providers.chatgpt||{},byok=providers&&providers.byok||{},models=providers&&providers.models||{};
  if(chat.connected&&chat.plan_usage_enabled&&(models.chatgpt||[]).length)found.push('chatgpt');
  if(byok.xai&&byok.xai.configured&&(models.xai||[]).length)found.push('xai');
  if(byok.openai&&byok.openai.configured&&(models.openai||[]).length)found.push('openai');
  found.push('mcp');
  return found;
}
function liveTargets(){const names=selectedTarget()==='all'?readyTargets():(liveProvider()?[liveProvider()]:[]);return names.filter(name=>name!=='mcp')}
function providerReady(){if(!providers||!providers.ready)return false;if(selectedTarget()==='all')return liveTargets().length>0;return !!liveProvider()}
function providerLabel(name){if(name==='chatgpt')return 'ChatGPT plan';if(name==='xai')return 'xAI';if(name==='openai')return 'OpenAI';if(name==='mcp')return 'Claude';return 'Model'}
function shortLabel(name){if(name==='chatgpt')return 'ChatGPT';if(name==='xai')return 'Grok';if(name==='openai')return 'OpenAI';if(name==='mcp')return 'Claude';return 'Model'}
function modeLabel(){const model=providers.active.model||'model';if(providers.active.provider==='chatgpt')return 'ChatGPT plan · '+model;if(providers.active.provider==='xai')return 'xAI API · '+model;return 'OpenAI API · '+model}
function syncTargetOptions(){
  const select=$('llm-target');if(!select.options||!select.options.length)return;
  const ready=new Set(readyTargets()),current=selectedTarget();
  for(const option of select.options)option.disabled=option.value!=='all'&&option.value!==current&&!ready.has(option.value);
}
function fillModels(select, models, selected){select.replaceChildren();for(const model of models||[]){const option=document.createElement('option');option.value=model.slug;option.textContent=model.display_name||model.slug;select.append(option)}if(selected)select.value=selected;select.hidden=!liveProvider()||!(models&&models.length)}
function paintConnection(){
  if(!providers)return;
  const chat=providers.chatgpt||{},usage=providers.usage||{};
  $('chatgpt-status').textContent=chat.connected?(chat.email?'Signed in as '+chat.email+'.':'Signed in.'):chat.registered?'Not connected. This installation can sign in again.':'Not connected.';
  const usingPlan=!!(chat.connected&&chat.plan_usage_enabled&&(providers.active.provider==='chatgpt'||(providers.active.provider==='all'&&readyTargets().includes('chatgpt'))));
  $('chatgpt-plan-badge').hidden=!usingPlan;
  $('chatgpt-disconnect').hidden=!chat.connected;$('chatgpt-enable').hidden=!(chat.connected&&!chat.plan_usage_enabled);$('chatgpt-connect').hidden=!!chat.connected;
  const planMessage=chat.connected&&!chat.plan_usage_enabled?'ChatGPT plan usage is not enabled, so NEXUS will not call a model with this account. Enable plan usage, or choose an API key.':'';
  const modelError=providers.models_error&&liveProvider()?providers.models_error[liveProvider()]||'':'';
  $('chatgpt-error').textContent=authMessage||planMessage||modelError||'';
  $('issuer-warning').hidden=providers.official_issuer!==false;
  $('issuer-warning').textContent=providers.official_issuer===false?'This installation is not using the default OpenAI authorization host.':'';
  $('xai-key-status').textContent=providers.byok.xai.configured?'Configured':'Not configured';
  $('openai-key-status').textContent=providers.byok.openai.configured?'Configured':'Not configured';
  $('byok-usage').textContent='API spend today '+money4(usage.daily_usd)+' of '+money2(usage.daily_cap_usd)+' · this month '+money4(usage.monthly_usd)+' · '+(usage.daily_input_tokens||0)+' in / '+(usage.daily_output_tokens||0)+' out today';
  if(document.activeElement!==$('active-provider'))$('active-provider').value=providers.active.provider||'mcp';
  if(document.activeElement!==$('llm-target'))$('llm-target').value=selectedTarget();
  syncTargetOptions();
  const models=providers.models&&liveProvider()?providers.models[liveProvider()]:[];
  fillModels($('model-picker'),models,providers.active.model);fillModels($('composer-model'),models,providers.active.model);
  const target=selectedTarget(),live=liveTargets();
  if(target==='all'){
    $('composer-mode').textContent='All LLMs · '+(live.length?live.map(shortLabel).concat(['Claude']).join(', '):'Claude');
    $('composer-hint').textContent=live.length?'Sends to every connected model and queues Claude. Approved memory is included only for live models. API-key calls stop at the daily cap.':'Only Claude is connected. The message is queued for MCP. No automatic AI calls.';
  }else if(providerReady()){
    $('composer-mode').textContent=modeLabel();
    $('composer-hint').textContent='Sends to the selected model. Approved memory is included only when checked. A reply is not saved as memory until you approve it.';
  }else{
    $('composer-mode').textContent='Claude · MCP queue';
    $('composer-hint').textContent='Claude picks up queued requests in its own app. No automatic AI calls.';
  }
  syncCollabButton();
}
function applyProviderStatus(data){providers=data;renderProviders()}
function renderProviders(){
  $('hub-agents').replaceChildren();$('connections').replaceChildren();$('usage').replaceChildren();
  const seen=taskRows.some(t=>['claimed','submitted','accepted'].includes(t.status));
  const chat=providers&&providers.chatgpt||{},byok=providers&&providers.byok||{xai:{},openai:{}},active=providers&&providers.active||{provider:'mcp'};
  const inAll=active.provider==='all',ready=new Set(readyTargets());
  const rows=[
    ['ChatGPT',chat.connected?(inAll&&ready.has('chatgpt')?'Included in All LLMs':chat.plan_usage_enabled&&active.provider==='chatgpt'?'Using ChatGPT plan':chat.plan_usage_enabled?'ChatGPT plan available':'Signed in · plan usage off'):'Not connected','chatgpt','◎'],
    ['Grok',byok.xai&&byok.xai.configured?(inAll&&ready.has('xai')?'Included in All LLMs':active.provider==='xai'?'API key active':'API key saved'):'Not configured','grok','𝕏'],
    ['OpenAI',byok.openai&&byok.openai.configured?(inAll&&ready.has('openai')?'Included in All LLMs':active.provider==='openai'?'API key active':'API key saved'):'Not configured','openai','○'],
    ['Claude',inAll&&ready.has('mcp')?'Queued with All LLMs':seen?'MCP activity recorded':'MCP status unverified','claude','✳']
  ];
  for(const [name,mode,kind,icon] of rows){
    for(const id of ['hub-agents','connections']){
      const card=el('div','','provider-row'),mark=el('span',icon,'provider-icon '+kind),info=el('div','','provider-info');
      info.append(el('strong',name),el('small',mode));card.append(mark,info);$(id).append(card);
    }
  }
  const usage=providers&&providers.usage||{daily_usd:'0',monthly_usd:'0',daily_cap_usd:'1.00'};
  const plan=!!(chat.plan_usage_enabled&&(active.provider==='chatgpt'||(inAll&&ready.has('chatgpt'))));
  for(const [label,value] of [['ChatGPT plan',plan?'Using plan · $0 extra':'Not in use'],['API today',money4(usage.daily_usd)+' of '+money2(usage.daily_cap_usd)],['API month',money4(usage.monthly_usd)]]){
    const row=el('div','','usage-row');row.append(el('span',label),el('small',value));$('usage').append(row);
  }
  $('counts').textContent=(plan?'Using ChatGPT plan · $0 extra · ':'')+'API '+money4(usage.daily_usd)+' of '+money2(usage.daily_cap_usd)+' today · '+money4(usage.monthly_usd)+' this month';
  paintConnection();
}
function allowAuthorize(url, host){try{const parsed=new URL(url);return parsed.protocol==='https:'&&parsed.hostname===host&&!parsed.username&&!parsed.password}catch(e){return false}}
async function loadProviders(){applyProviderStatus(await api('/providers'))}
async function startChatGPT(purpose){
  authMessage='';
  try{
    const data=await api('/auth/chatgpt/start',{purpose});
    if(!allowAuthorize(data.authorize_url, providers&&providers.authorize_host)){$('chatgpt-error').textContent='The sign-in URL was rejected.';return}
    location.assign(data.authorize_url);
  }catch(e){$('chatgpt-error').textContent=e.message}
}
async function saveKey(provider, value){applyProviderStatus(await api('/providers/byok',{provider,api_key:value}))}
async function saveActive(provider, model){applyProviderStatus(await api('/providers/active',{provider,model:model||null}))}
function readAuthResult(){
  let params;try{params=new URLSearchParams(location.search)}catch(e){return}
  const flag=params.get('chatgpt');if(!flag)return;
  const reasons={plan_off:'Signed in, but ChatGPT plan usage is not enabled. Allow it on the consent screen, or use your own API key.',denied:'Sign-in was cancelled. Continue with ChatGPT to try again.',state:'That sign-in attempt did not match. Start again.',incomplete:'ChatGPT did not return a client registration. Start again. The saved host id will be reused.',exchange:'Token exchange failed. The client registration was kept. Start sign-in again.',identity:'The ID token could not be verified. No session was stored. Start again.'};
  if(flag==='connected'){notice('Signed in with ChatGPT.');if(providers&&providers.chatgpt&&providers.chatgpt.plan_usage_enabled&&selectedTarget()!=='chatgpt')saveActive('chatgpt',null).catch(e=>notice(e.message));}else authMessage=reasons[flag]||'ChatGPT sign-in did not finish.';
  try{history.replaceState(null,'',location.pathname)}catch(e){}
}
function usageLabel(turn){const usage=turn.usage||{};const cost=usage.billing==='chatgpt_plan'?'$0 extra':usage.estimated_usd!=null?'$'+Number(usage.estimated_usd).toFixed(4)+' estimated':'';return (usage.input_tokens||0)+' in / '+(usage.output_tokens||0)+' out'+(cost?' · '+cost:'')}
function groupTurns(rows){
  const groups=[];
  for(const turn of rows){
    const key=turn.usage&&turn.usage.fanout||null,last=groups[groups.length-1];
    if(key&&last&&last.key===key)last.turns.push(turn);
    else groups.push({key:key||('turn:'+turn.id),prompt:turn.prompt,turns:[turn]});
  }
  return groups;
}
function linkedTaskIds(){const ids=new Set();for(const turn of chatRows){const id=turn.usage&&turn.usage.task_id;if(id)ids.add(String(id))}return ids}
function renderChat(rows){
  chatRows=rows||[];
  liveReplies.clear();liveGroup=null;
  const root=$('chat-log');root.replaceChildren();
  for(const group of groupTurns(rows)){
    const card=el('article','','task-card'+(group.turns.length>1?' fanout':''));
    card.append(el('div',group.prompt,'task-user'));
    for(const turn of group.turns){
      const who=providerLabel(turn.provider);
      const meta=el('div','','task-meta');meta.append(el('span',who+' · '+turn.model),el('span',usageLabel(turn),'task-state'));
      const answer=el('div','','entry');answer.append(el('strong',who),el('div',turn.response||'The model completed with no text.'));
      card.append(meta,answer);
      if(turn.response){const propose=el('button','Propose memory note','quiet');propose.type='button';propose.onclick=()=>proposeTurn(turn.id);card.append(propose)}
    }
    root.append(card);
  }
  updateReview();
  if(taskRows.length)paintTaskList();
}
async function loadChat(){const id=current;if(!id){chatRows=[];$('chat-log').replaceChildren();return}const rows=await api('/projects/'+id+'/chat');if(id!==current)return;renderChat(rows)}
async function proposeTurn(turnId){const id=current;try{await api('/projects/'+id+'/chat/'+turnId+'/propose',{});if(id===current){$('task-status').textContent='Memory suggestion added. Approve it before it becomes saved memory.';await loadProposals(true)}}catch(e){if(id===current)$('task-status').textContent=e.message}}
function deliveryStatus(result){
  if(!result||!Array.isArray(result.turns))return 'Reply saved locally.';
  const replied=result.turns.map(turn=>providerLabel(turn.provider));
  const queued=result.task?' Claude queued.':'';
  const problems=(result.errors||[]).filter(item=>item&&item.detail).map(item=>providerLabel(item.provider)+': '+item.detail);
  const head=replied.length?replied.join(', ')+' replied.':'No live model replied.';
  return (head+queued+(problems.length?' '+problems.join(' '):'')).trim();
}
function bindStream(control){streamControl=control}
function cancelStream(){if(streamControl){const control=streamControl;streamControl=null;control.abort()}}
function setStreamBusy(on){$('stop-stream').hidden=!on;$('task-create').hidden=!!on;if(!on)$('task-create').disabled=false;syncCollabButton()}
function streamHeaders(){const headers=authHeaders(true);headers.Accept='text/event-stream';return headers}
function parseSseBlock(block){
  let event='message',dataLines=[];
  for(const line of String(block||'').split(/\r?\n/)){
    if(!line||line.startsWith(':'))continue;
    const cut=line.indexOf(':');
    const field=cut<0?line:line.slice(0,cut);
    let value=cut<0?'':line.slice(cut+1);
    if(value.startsWith(' '))value=value.slice(1);
    if(field==='event')event=value;
    else if(field==='data')dataLines.push(value);
  }
  if(!dataLines.length)return null;
  try{return {event,data:JSON.parse(dataLines.join('\n'))}}catch(e){return null}
}
function beginLiveCards(prompt,targets){
  const list=Array.isArray(targets)?targets:[];
  const card=el('article','','task-card live'+(list.length>1?' fanout':''));
  if(prompt)card.append(el('div',prompt,'task-user'));
  liveGroup=card;
  for(const target of list)ensureLiveReply(target.provider||target,target.model||'');
  $('chat-log').append(card);
  $('chat-empty').hidden=true;
  $('stream').scrollTop=$('stream').scrollHeight;
  return card;
}
function ensureLiveReply(provider,model){
  if(liveReplies.has(provider))return liveReplies.get(provider);
  if(!liveGroup){beginLiveCards('',[{provider:provider,model:model||''}]);return liveReplies.get(provider)}
  const card=liveGroup;
  const meta=el('div','','task-meta'),who=el('span',providerLabel(provider)+(model?' · '+model:'')),state=el('span','Streaming','task-state live-state');
  meta.append(who,state);
  const answer=el('div','','entry');
  answer.append(el('strong',providerLabel(provider)));
  const text=el('span','','stream-text'),cursor=el('span','','stream-cursor');
  cursor.setAttribute('aria-hidden','true');
  const body=el('div','','stream-body');
  body.append(text,cursor);
  answer.append(body);
  card.append(meta,answer);
  const reply={card,state,text,cursor,answer,model:model||''};
  liveReplies.set(provider,reply);
  return reply;
}
function appendLiveDelta(provider,text){
  const reply=liveReplies.get(provider)||ensureLiveReply(provider,'');
  reply.text.textContent+=text||'';
  reply.cursor.hidden=false;
  reply.state.textContent='Streaming';
  $('stream').scrollTop=$('stream').scrollHeight;
}
function failLiveCard(provider,detail){
  const reply=liveReplies.get(provider)||ensureLiveReply(provider,'');
  reply.cursor.hidden=true;
  reply.state.textContent='Failed';
  reply.state.className='task-state';
  if(!reply.text.textContent)reply.text.textContent=detail||'The model stopped before it finished.';
  else reply.answer.append(el('small',detail||'Stopped.','stream-error'));
}
async function readSse(response,onEvent){
  let buffer='',decoder=null;
  const decode=value=>{
    if(typeof value==='string')return value;
    if(!decoder){if(typeof TextDecoder==='undefined')return '';decoder=new TextDecoder()}
    return decoder.decode(value,{stream:true});
  };
  const consume=async chunk=>{
    buffer+=chunk;
    let idx;
    while((idx=buffer.indexOf('\n\n'))>=0){
      const parsed=parseSseBlock(buffer.slice(0,idx));
      buffer=buffer.slice(idx+2);
      if(parsed)await onEvent(parsed);
    }
  };
  const body=response.body;
  if(body&&typeof body.getReader==='function'){
    const reader=body.getReader();
    while(true){
      const step=await reader.read();
      if(step.done)break;
      await consume(decode(step.value));
    }
  }else if(body&&typeof body[Symbol.asyncIterator]==='function'){
    for await(const chunk of body)await consume(decode(chunk));
  }else if(typeof response.text==='function'){
    await consume(await response.text());
  }
  if(buffer.trim())await consume(buffer+'\n\n');
}
async function onStreamEvent(msg,state){
  const data=msg.data||{};
  if(msg.event==='ready'){
    const targets=(data.providers||[]).map(item=>typeof item==='string'?{provider:item,model:''}:{provider:item.provider,model:item.model||''});
    beginLiveCards(state.prompt,targets);
    if(data.task){state.queued=data.task;if(data.task.id)taskFilter=data.task.id;try{await loadTasks(true)}catch(e){}}
  }else if(msg.event==='delta'){
    appendLiveDelta(data.provider,data.text||'');
  }else if(msg.event==='done'&&data.turn){
    state.finished.push(data.turn);
    const reply=liveReplies.get(data.provider||data.turn.provider);
    if(reply){reply.cursor.hidden=true;reply.state.textContent='Done';reply.state.className='task-state';if(data.turn.response)reply.text.textContent=data.turn.response}
  }else if(msg.event==='error'){
    state.errors.push({provider:data.provider,detail:data.detail||'The model stopped before it finished.'});
    failLiveCard(data.provider,data.detail);
  }else if(msg.event==='end'&&Array.isArray(data.errors)){
    state.errors=data.errors;
  }
}
async function sendLive(){
  const id=current,prompt=$('task-objective').value.trim();if(!prompt)return;
  const target=selectedTarget();
  const state={prompt,finished:[],errors:[],queued:null,stopped:false};
  const control=typeof AbortController==='undefined'?{abort(){},signal:undefined}:new AbortController();
  bindStream(control);
  taskBusy=true;setStreamBusy(true);
  $('task-status').textContent=target==='all'?'Streaming connected models…':'Streaming the reply…';
  try{
    const response=await fetch('/api/projects/'+id+'/chat/stream',{method:'POST',credentials:'same-origin',headers:streamHeaders(),body:JSON.stringify({prompt,include_notes:!!$('include-memory').checked,model:target==='all'?null:(providers.active.model||null),target}),signal:control.signal});
    if(!response.ok){
      let detail='Request failed';
      try{const body=await response.json();if(typeof body.detail==='string')detail=body.detail}catch(e){}
      if(response.status===401){showSignedOut();throw Error(detail)}
      throw Error(detail);
    }
    const type=(response.headers&&response.headers.get&&response.headers.get('content-type'))||'';
    if(type.indexOf('text/event-stream')<0){
      const body=await response.json();
      if(id!==current)return;
      $('task-objective').value='';
      $('task-status').textContent=deliveryStatus(body&&body.turns?body:{turns:[body],task:null,errors:[]});
      if(body&&body.task){taskFilter=body.task.id;await loadTasks(true)}
      return;
    }
    if(id===current)$('task-objective').value='';
    await readSse(response,msg=>onStreamEvent(msg,state));
    if(id===current&&!state.stopped)$('task-status').textContent=deliveryStatus({turns:state.finished,task:state.queued,errors:state.errors});
  }catch(e){
    if(e&&e.name==='AbortError'){state.stopped=true;if(id===current)$('task-status').textContent='Stopped.'}
    else if(id===current)$('task-status').textContent=e.message;
  }finally{
    bindStream(null);setStreamBusy(false);taskBusy=false;
    if(id===current){
      try{await loadChat()}catch(e){if(!state.stopped)$('task-status').textContent=e.message}
      if(state.queued){try{await loadTasks(true)}catch(e){}}
      try{await loadProviders()}catch(e){}
      $('stream').scrollTop=$('stream').scrollHeight;
    }
  }
}
$('stop-stream').hidden=true;
$('stop-stream').onclick=()=>cancelStream();
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&streamControl){e.preventDefault();cancelStream()}});
function syncCollabButton(){
  const button=$('collab-run');
  if(!button)return;
  const live=selectedTarget()==='all'?liveTargets():(liveProvider()?[liveProvider()]:[]);
  button.disabled=!!collabBusy||!!taskBusy||!live.length;
}
function collabId(){
  try{if(typeof crypto!=='undefined'&&crypto.randomUUID)return crypto.randomUUID()}catch(e){}
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(c){const n=Math.random()*16|0;return (c==='x'?n:(n&3|8)).toString(16)});
}
function collabKind(role,selfCritique){
  if(role==='synthesis')return 'Final synthesis';
  if(role==='critique')return selfCritique?'Self-critique':'Critique';
  return 'Draft';
}
function collabCardTitle(output,role,selfCritique){
  if(output&&output.card_label)return output.card_label;
  const who=providerLabel(output&&output.provider);
  return collabKind(role,selfCritique)+' · '+who+(output&&output.model?' · '+output.model:'');
}
function collabStatusText(run){
  if(!run)return 'Collaboration finished.';
  if(run.status==='cancelled')return 'Collaboration cancelled.';
  if(run.status==='failed')return run.error||'The collaboration did not produce a final synthesis.';
  const who=run.synthesizer?providerLabel(run.synthesizer.provider)+(run.synthesizer.model?' · '+run.synthesizer.model:''):'a connected model';
  return 'Final synthesis by '+who+'.'+(run.task_id?' Claude was queued separately.':'')+(run.task_error?' Claude was not queued: '+run.task_error:'');
}
function collabBlock(run,open){
  const block=document.createElement('details');
  block.className='collab-run';
  block.open=!!open;
  const snippet=(run.prompt||'').replace(/\s+/g,' ').slice(0,80);
  const state=run.status==='completed'?'Completed':run.status==='cancelled'?'Cancelled':run.status==='failed'?'Failed':'Running';
  block.append(el('summary','Collaboration · '+state+(snippet?' · '+snippet:'')));
  block.append(el('div',run.prompt||'','task-user'));
  for(const round of run.rounds||[]){
    const section=document.createElement('details');
    section.className='collab-round';
    section.open=!!open;
    section.append(el('summary',round.label||('Round '+round.round)));
    const outputs=round.outputs||[];
    if(!outputs.length)section.append(el('p','No output in this round.','muted'));
    for(const output of outputs){
      const card=el('div','','collab-card'+(output.status==='error'?' error':'')+(round.role==='synthesis'?' synthesis':''));
      card.append(el('strong',collabCardTitle(output,round.role,!!run.self_critique)));
      if(output.body)card.append(el('div',output.body));
      if(output.error)card.append(el('p',output.error,'collab-error'));
      section.append(card);
    }
    block.append(section);
  }
  if(run.task_id)block.append(el('p','Claude queued separately. It does not join the live rounds.','muted'));
  if(run.task_error)block.append(el('p',run.task_error,'collab-error'));
  if(run.synthesis&&run.status==='completed'){
    const propose=el('button','Propose memory from synthesis','quiet');
    propose.type='button';
    propose.onclick=()=>proposeCollab(run.id);
    block.append(propose);
  }
  if(run.status==='running'){
    const cancel=el('button','Cancel collaboration','quiet');
    cancel.type='button';
    cancel.onclick=()=>cancelCollab(run.id);
    block.append(cancel);
  }
  return block;
}
function renderCollab(runs){
  const root=$('collab-panel');
  root.replaceChildren();
  if(!runs||!runs.length){root.hidden=true;updateReview();return}
  root.hidden=false;
  runs.forEach((run,index)=>root.append(collabBlock(run,index===0)));
  updateReview();
}
async function loadCollab(){
  const id=current;
  if(!id){$('collab-panel').replaceChildren();$('collab-panel').hidden=true;return}
  const runs=await api('/projects/'+id+'/collab');
  if(id!==current)return;
  renderCollab(runs);
}
async function proposeCollab(runId){
  const id=current;
  try{
    await api('/projects/'+id+'/collab/'+runId+'/propose',{});
    if(id===current){$('task-status').textContent='Memory suggestion added from the synthesis. Approve it before it becomes saved memory.';await loadProposals(true)}
  }catch(e){if(id===current)$('task-status').textContent=e.message}
}
async function cancelCollab(runId){
  const id=current;
  try{
    await api('/projects/'+id+'/collab/'+runId+'/cancel',{});
    if(id!==current)return;
    $('task-status').textContent='Collaboration cancelled.';
    await loadCollab();
  }catch(e){if(id===current&&!(collabBusy&&/not found/i.test(e.message||'')))$('task-status').textContent=e.message}
}
async function startCollab(){
  const id=current,prompt=$('task-objective').value.trim();
  if(!id||!prompt||collabBusy||taskBusy)return;
  const target=selectedTarget();
  const live=target==='all'?liveTargets():(liveProvider()?[liveProvider()]:[]);
  if(!live.length){$('task-status').textContent='Collaboration needs a connected live model. Nothing was sent.';return}
  const runId=collabId();
  activeCollabId=runId;
  collabBusy=true;
  $('collab-run').disabled=true;
  $('task-create').disabled=true;
  $('collab-cancel').hidden=false;
  $('task-status').textContent='Running Brainstorm, Critique, and Synthesize.';
  const timer=setInterval(()=>{loadCollab().catch(()=>{})},1500);
  try{
    const run=await api('/projects/'+id+'/collab',{id:runId,prompt,include_notes:!!$('include-memory').checked,model:target==='all'?null:(providers.active.model||null),target});
    if(id!==current)return;
    $('task-objective').value='';
    $('task-status').textContent=collabStatusText(run);
    await loadCollab();
    if(run&&run.task_id){try{await loadTasks(true)}catch(e){}}
    try{await loadProviders()}catch(e){}
    $('stream').scrollTop=$('stream').scrollHeight;
  }catch(e){if(id===current)$('task-status').textContent=e.message}
  finally{
    clearInterval(timer);
    collabBusy=false;
    activeCollabId=null;
    $('collab-cancel').hidden=true;
    $('task-create').disabled=false;
    syncCollabButton();
  }
}
$('collab-run').onclick=startCollab;
$('collab-cancel').onclick=()=>{if(activeCollabId)cancelCollab(activeCollabId)};
$('chatgpt-connect').onclick=()=>startChatGPT('signin');
$('chatgpt-enable').onclick=()=>startChatGPT('enable_plan');
$('chatgpt-disconnect').onclick=async()=>{try{const data=await api('/auth/chatgpt/disconnect',{});authMessage=data.revocation_confirmed?'Disconnected.':'Disconnected on this machine. Remote revocation was not confirmed. You can also disconnect NEXUS in ChatGPT settings.';applyProviderStatus(data)}catch(e){$('chatgpt-error').textContent=e.message}};
$('xai-key-form').onsubmit=async e=>{e.preventDefault();try{await saveKey('xai',$('xai-key').value);$('xai-key').value=''}catch(err){notice(err.message)}};
$('openai-key-form').onsubmit=async e=>{e.preventDefault();try{await saveKey('openai',$('openai-key').value);$('openai-key').value=''}catch(err){notice(err.message)}};
$('xai-key-clear').onclick=()=>saveKey('xai','').then(()=>{$('xai-key').value=''}).catch(e=>notice(e.message));
$('openai-key-clear').onclick=()=>saveKey('openai','').then(()=>{$('openai-key').value=''}).catch(e=>notice(e.message));
async function onTargetChange(select){
  const next=select.value,previous=selectedTarget();
  if(next===previous)return;
  try{await saveActive(next,null)}
  catch(e){notice(e.message);select.value=previous}
}
$('active-provider').onchange=$('llm-target').onchange=function(){return onTargetChange(this)};
$('model-picker').onchange=$('composer-model').onchange=async function(){if(!liveProvider())return;const previous=providers.active.model||'';try{await saveActive(liveProvider(),this.value)}catch(e){notice(e.message);this.value=previous}};
for(const name of names){const a=el('div','','agent'),l=el('label',''),c=document.createElement('input');c.type='checkbox';c.checked=true;c.value=name;l.append(c,el('b',name));a.append(l,el('small','Simulation only'));$('agents').append(a)}
async function newChat(){
  if(!ready||creatingContext)return;
  if(!current){creatingContext=true;try{const p=await api('/projects',{name:'NEXUS'});current=p.id;await loadProjects();notice('Local context created. Configure Claude MCP for this context before it can pick up tasks.')}catch(e){notice(e.message);return}finally{creatingContext=false}}
  taskFilter=null;$('task-objective').value='';$('task-status').textContent='';show('workspace');switchView('chat');applyTaskFilter();$('task-objective').focus();
}
$('home').onclick=$('nav-home').onclick=$('back').onclick=()=>show('hub');
$('begin').onclick=$('nav-chat').onclick=$('new-project').onclick=newChat;
$('manage').onclick=$('nav-settings').onclick=$('integrations').onclick=()=>show('setup');
$('continue').onclick=()=>{if(!current){newChat();return}show('workspace');switchView('tools')};
$('advanced-memory').onclick=()=>switchView('memory');$('advanced-back').onclick=()=>switchView('tools');
$('toggle-project').onclick=()=>{$('project-form').hidden?openProjectForm():closeProjectForm()};
function openProjectForm(){$('project-form').hidden=false;$('toggle-project').setAttribute('aria-expanded','true');$('project-name').focus()}
function closeProjectForm(){$('project-form').hidden=true;$('toggle-project').setAttribute('aria-expanded','false')}
function switchView(view){for(const name of ['chat','memory','tools'])$(name+'-view').hidden=name!==view;for(const button of document.querySelectorAll('[data-view]'))button.classList.toggle('active',button.dataset.view===view);if(view==='chat')refreshActivity(true).catch(e=>notice(e.message));}
for(const button of document.querySelectorAll('[data-view]'))button.onclick=()=>switchView(button.dataset.view);
$('review-link').onclick=()=>{taskFilter='all';switchView('chat');applyTaskFilter();const pending=document.querySelector('.needs-review')||$('proposals-panel');pending.scrollIntoView({block:'center',behavior:'smooth'})};$('refresh-all').onclick=()=>refreshActivity(true).catch(e=>notice(e.message));
async function loadProjects(){projects=await api('/projects');if(!projects.some(p=>p.id===current)){try{current=localStorage.getItem('nexus-context')}catch{}if(!projects.some(p=>p.id===current))current=projects[0]?.id??null;}renderProjects();await history();await loadHandoffs();await loadProposals();await loadTasks();await loadChat();await loadCollab()}
function renderProjects(){$('projects').replaceChildren();if(!projects.length)$('projects').append(el('small','No workspaces yet'));for(const p of projects){const b=el('button',p.name,'project'+(p.id===current?' selected':''));b.onclick=async()=>{current=p.id;taskRows=[];taskFilter='all';taskSignature='';proposalSignature='';try{localStorage.setItem('nexus-context',current)}catch{}renderProjects();renderRecent();$('result').replaceChildren();$('handoffs').replaceChildren();$('proposals').replaceChildren();$('tasks').replaceChildren();$('chat-log').replaceChildren();$('collab-panel').replaceChildren();$('collab-panel').hidden=true;$('task-status').textContent='';$('task-objective').value='';$('proposal-status').textContent='';$('handoff-status').textContent='';$('handoff-objective').value='';$('handoff-notes').checked=false;message('');try{await history();await loadHandoffs();await loadProposals();await loadTasks();await loadChat();await loadCollab()}catch(e){notice(e.message)}};$('projects').append(b)}$('title').textContent='Conversation';$('empty').hidden=!!current;$('project-content').hidden=!current;renderProviders()}
async function history(){$('notes').replaceChildren();$('history').replaceChildren();if(!current)return;const id=current,d=await api('/projects/'+id+'/history');if(id!==current)return;$('notes').replaceChildren();$('history').replaceChildren();for(const n of d.notes)entry($('notes'),new Date(n.created_at).toLocaleString(),n.body);for(const s of d.sessions){const details=document.createElement('details');details.className='entry';details.append(el('summary',s.objective));for(const a of s.result.responses)entry(details,a.agent,a.text);entry(details,'Consensus',s.result.consensus);$('history').append(details)}if(!d.notes.length)$('notes').append(el('small','No saved memories yet.'));if(!d.sessions.length)$('history').append(el('small','No sessions yet.'))}
$('project-form').onsubmit=async e=>{e.preventDefault();if(!ready)return;try{notice('');const p=await api('/projects',{name:$('project-name').value});current=p.id;taskFilter='all';try{localStorage.setItem('nexus-context',current)}catch{}$('project-name').value='';$('task-objective').value='';closeProjectForm();$('result').replaceChildren();message('');await loadProjects()}catch(e){notice(e.message)}};
$('note-form').onsubmit=async e=>{e.preventDefault();if(!current)return;try{notice('');await api('/projects/'+current+'/notes',{body:$('note').value});$('note').value='';await history()}catch(e){notice(e.message)}};
$('brainstorm').onsubmit=async e=>{e.preventDefault();if(!current||busy)return;const id=current,agents=[...$('agents').querySelectorAll('input:checked')].map(c=>c.value);if(!agents.length){message('Select at least one agent.');return}busy=true;$('run').disabled=true;message('Running local simulation…');$('result').replaceChildren();try{const s=await api('/brainstorm',{project_id:id,objective:$('objective').value,agents,mode:'simulation'});if(id===current){for(const a of s.result.responses)entry($('result'),a.agent+' · simulation',a.text);entry($('result'),'Consensus',s.result.consensus);message('Saved. 0 provider calls.')}await history()}catch(e){if(id===current)message(e.message)}finally{busy=false;$('run').disabled=false}};
// Manual provider handoffs: explicit user transfer only.
const roles={ChatGPT:'Architect',Claude:'Engineer',Grok:'Researcher'};
$('handoff-provider').onchange=()=>{$('handoff-role').value=roles[$('handoff-provider').value]};
const providerLinks={ChatGPT:'https://chatgpt.com/',Claude:'https://claude.ai/',Grok:'https://grok.com/'};
let handoffBusy=false;
async function loadHandoffs(){
  const id=current;
  if(!id){$('handoffs').replaceChildren();return}
  const rows=await api('/projects/'+id+'/handoffs');
  if(id!==current)return;
  const root=$('handoffs');root.replaceChildren();
  if(!rows.length)root.append(el('small','No handoffs yet. Prepare a task to begin.'));
  for(const h of rows){
    const card=document.createElement('details');card.className='entry';card.open=!h.response;
    card.append(el('summary',h.provider+' · '+h.role+' · '+(h.response?'Response saved':'Awaiting response')),el('p',h.objective),el('small','Prompt snapshot · '+new Date(h.created_at).toLocaleString()));
    const prompt=document.createElement('textarea');prompt.value=h.prompt;prompt.readOnly=true;prompt.rows=8;prompt.setAttribute('aria-label','Prepared prompt');
    card.append(prompt);
    const actions=el('div','','handoff-actions');
    const copy=el('button','Copy prompt','quiet');copy.type='button';copy.onclick=async()=>{try{await navigator.clipboard.writeText(h.prompt);copy.textContent='Copied'}catch{prompt.focus();prompt.select();copy.textContent='Select and copy manually'}};
    const link=el('a','Open '+h.provider,'provider-link');link.href=providerLinks[h.provider];link.target='_blank';link.rel='noopener noreferrer';
    actions.append(copy,link);card.append(actions);
    if(h.response){
      entry(card,'User-imported response · '+new Date(h.completed_at).toLocaleString(),h.response);
      const promote=el('button','Review as memory note','quiet');promote.type='button';promote.onclick=()=>{if(id!==current)return;switchView('memory');$('note-form').closest('details').open=true;const field=$('note');field.value=('Source: '+h.provider+' (user-imported handoff '+h.id+')\n'+h.response).slice(0,8000);field.focus();field.scrollIntoView({block:'center'});notice('Review or shorten the excerpt, then save it only if it should become project memory.')};card.append(promote);
    }else{
      const f=document.createElement('form'),area=document.createElement('textarea'),save=el('button','Save response');
      area.maxLength=12000;area.required=true;area.placeholder='Paste the response from '+h.provider;area.setAttribute('aria-label','Imported response');
      f.append(el('label','User-imported response (not independently verified)'),area,save);
      f.onsubmit=async e=>{e.preventDefault();if(id!==current||save.disabled)return;save.disabled=true;try{await api('/projects/'+id+'/handoffs/'+h.id+'/response',{text:area.value});if(id===current){$('handoff-status').textContent='Response saved locally.';await loadHandoffs()}}catch(err){if(id===current)$('handoff-status').textContent=err.message}finally{save.disabled=false}};
      card.append(f);
    }
    root.append(card);
  }
}
$('handoff-form').onsubmit=async e=>{
  e.preventDefault();if(!current||handoffBusy)return;
  const id=current;handoffBusy=true;$('handoff-create').disabled=true;
  try{await api('/projects/'+id+'/handoffs',{provider:$('handoff-provider').value,role:$('handoff-role').value,objective:$('handoff-objective').value,include_notes:$('handoff-notes').checked});
  if(id===current){$('handoff-objective').value='';$('handoff-status').textContent='Prompt prepared. Review the snapshot before copying it to your AI app.';await loadHandoffs()}}
  catch(err){if(id===current)$('handoff-status').textContent=err.message}
  finally{handoffBusy=false;$('handoff-create').disabled=false}
};
// One prompt, one conversation stream. Only local GETs are polled.
let taskBusy=false, refreshing=false, taskSignature='', proposalSignature='', pendingTasks=0, pendingProposals=0, taskCount=0, chatRows=[], streamControl=null, liveGroup=null, liveReplies=new Map();
function applyTaskFilter(){
  for(const card of $('tasks').children)card.hidden=taskFilter!=='all'&&card.dataset.taskId!==taskFilter;
  for(const button of $('recent-chats').children)button.classList.toggle('selected',button.dataset.taskId===taskFilter&&!$('workspace').hidden);
}
function renderRecent(){
  const root=$('recent-chats');root.replaceChildren();
  for(const t of [...taskRows].sort((a,b)=>new Date(b.created_at)-new Date(a.created_at))){
    const b=el('button',t.title||t.objective.slice(0,80),'project recent');b.dataset.taskId=t.id;b.title=t.title||t.objective;
    b.onclick=()=>{taskFilter=t.id;show('workspace');switchView('chat');applyTaskFilter()};root.append(b);
  }applyTaskFilter();
}
function updateReview(){
  $('review-count').textContent=pendingTasks+pendingProposals;
  $('review-link').hidden=!(pendingTasks+pendingProposals);
  $('proposals-panel').hidden=!pendingProposals;
  $('chat-empty').hidden=taskCount>0||pendingProposals>0||$('chat-log').children.length>0||$('collab-panel').children.length>0;
}
async function loadProposals(force=false){
  const id=current;if(!id){$('proposals').replaceChildren();return}
  const rows=await api('/projects/'+id+'/proposals');if(id!==current)return;
  const pending=rows.filter(p=>p.status==='pending');
  const sig=id+JSON.stringify(rows);if(!force&&sig===proposalSignature)return;
  proposalSignature=sig;pendingProposals=pending.length;
  const root=$('proposals');root.replaceChildren();const reviewed=$('reviewed-proposals');reviewed.replaceChildren();for(const p of rows.filter(p=>p.status!=='pending'))entry(reviewed,p.status.toUpperCase()+' · '+p.source,p.body);if(!reviewed.children.length)reviewed.append(el('small','No reviewed suggestions.'));
  for(const p of pending){
    const box=el('div','','entry needs-review');
    box.append(el('strong','Memory suggestion'),el('small',p.source),el('div',p.body));
    const actions=el('div','','handoff-actions'),approve=el('button','Approve & remember'),reject=el('button','Dismiss','quiet');
    approve.type=reject.type='button';
    async function review(decision){
      if(id!==current||approve.disabled)return;
      approve.disabled=reject.disabled=true;
      try{await api('/projects/'+id+'/proposals/'+p.id+'/review',{decision});if(id===current){$('proposal-status').textContent='';$('task-status').textContent=decision==='approve'?'Memory approved and saved.':'Suggestion dismissed.';await loadProposals(true);await history()}}
      catch(err){if(id===current)$('proposal-status').textContent=err.message}
      finally{approve.disabled=reject.disabled=false}
    }
    approve.onclick=()=>review('approve');reject.onclick=()=>review('reject');actions.append(approve,reject);box.append(actions);root.append(box);
  }
  updateReview();
}
$('refresh-proposals').onclick=()=>loadProposals(true).catch(e=>$('proposal-status').textContent=e.message);
function paintTaskList(){
  const id=current,rows=taskRows,echoed=linkedTaskIds();
  const root=$('tasks');root.replaceChildren();
  for(const task of [...rows].sort((a,b)=>new Date(a.created_at)-new Date(b.created_at))){
    const card=el('article','','task-card'+(task.status==='submitted'?' needs-review':''));
    card.dataset.taskId=task.id;
    const taskMeta=el('div','','task-meta');taskMeta.append(el('span','Claude · '+new Date(task.created_at).toLocaleString()),el('span',task.status==='submitted'?'Awaiting review':task.status==='accepted'?'Completed':task.status==='claimed'?'In progress':'Queued','task-state'));
    if(!echoed.has(String(task.id)))card.append(el('div',task.objective,'task-user'));
    card.append(taskMeta);
    if(task.status==='queued'){
      const message=el('p','Claude can retrieve this assignment in its own desktop app.');
      const copy=el('button','Copy pickup instruction','quiet');copy.type='button';copy.onclick=async()=>{try{await navigator.clipboard.writeText('Use the NEXUS list_assigned_tasks tool, claim the queued task, retrieve relevant project memory, complete it and submit the result.');copy.textContent='Copied'}catch{copy.textContent='Copy unavailable; ask Claude to check NEXUS tasks.'}};
      card.append(message,copy);
    }
    for(const sub of task.submissions){
      const result=el('div','','entry');result.append(el('strong','Claude · '+(sub.status==='pending'?'Result':sub.status)),el('div',sub.body));card.append(result);
      if(sub.status==='pending'&&task.status==='submitted'){
        const actions=el('div','','handoff-actions'),approve=el('button',sub.body.length>7400?'Accept & remember excerpt':'Accept & remember'),accept=el('button','Accept only','quiet'),sendBack=el('button','Return','quiet');
        approve.type=accept.type=sendBack.type='button';
        async function review(decision,remember){
          if(id!==current||approve.disabled)return;
          approve.disabled=accept.disabled=sendBack.disabled=true;
          try{await api('/projects/'+id+'/tasks/'+task.id+'/review',{decision,submission_id:sub.id,remember});if(id===current){$('task-status').textContent=decision==='accept'?(remember?'Completed; remembered in project notes.':'Completed; result saved in history.'):'Task returned to queue.';await loadTasks(true);await history()}}
          catch(err){if(id===current)$('task-status').textContent=err.message}
          finally{approve.disabled=accept.disabled=sendBack.disabled=false}
        }
        approve.onclick=()=>review('accept',true);accept.onclick=()=>review('accept',false);sendBack.onclick=()=>review('return',false);actions.append(approve,accept,sendBack);card.append(actions);
      }
    }
    root.append(card);
  }
  renderRecent();renderProviders();updateReview();
}
async function loadTasks(force=false){
  const id=current;if(!id){$('tasks').replaceChildren();return}
  const rows=await api('/projects/'+id+'/tasks');if(id!==current)return;
  const sig=id+JSON.stringify(rows);if(!force&&sig===taskSignature)return;
  taskSignature=sig;taskRows=rows;taskCount=rows.length;pendingTasks=rows.filter(t=>t.status==='submitted').length;
  paintTaskList();
}
$('task-form').onsubmit=async e=>{
  e.preventDefault();if(!current||taskBusy||collabBusy)return;const id=current,objective=$('task-objective').value.trim();if(!objective)return;
  if($('llm-target').value!==selectedTarget()){try{await saveActive($('llm-target').value,null)}catch(err){$('task-status').textContent=err.message;$('llm-target').value=selectedTarget();return}}
  if(providerReady()){await sendLive();return}
  if(liveProvider()){$('task-status').textContent=$('chatgpt-error').textContent||'The selected provider is not ready. Nothing was sent.';return}
  const title=objective.replace(/\s+/g,' ').slice(0,116);
  taskBusy=true;$('task-create').disabled=true;
  try{const task=await api('/projects/'+id+'/tasks',{title,objective,assignee:'Claude'});
    if(id===current){taskFilter=task.id;$('task-objective').value='';$('task-status').textContent='Task queued. Open Claude Desktop to pick it up.';await loadTasks(true);$('stream').scrollTop=$('stream').scrollHeight}}
  catch(err){if(id===current)$('task-status').textContent=err.message}
  finally{taskBusy=false;$('task-create').disabled=false;syncCollabButton()}
};
$('task-objective').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('task-form').requestSubmit()}});
async function refreshActivity(force=false){
  if(refreshing||!current)return;refreshing=true;
  try{await Promise.all([loadProposals(force),loadTasks(force)])}finally{refreshing=false}
}
$('refresh-tasks').onclick=()=>refreshActivity(true).catch(e=>$('task-status').textContent=e.message);
setInterval(()=>{if(!document.hidden&&!$('workspace').hidden&&!$('chat-view').hidden&&current)refreshActivity().catch(()=>{})},4500);
// Procedural star: no downloaded assets, model inference, or graphics framework.
const canvas=$('core'),ctx=canvas.getContext('2d');let w=0,h=0,t=0,last=0,frame=0;const preference=matchMedia('(prefers-reduced-motion: reduce)');let paused=preference.matches;try{const saved=localStorage.getItem('nexus-motion');if(saved!==null)paused=saved==='paused'}catch{};
const stars=Array.from({length:130},(_,i)=>({x:((i*137.508)%997)/997,y:((i*73.71)%991)/991,r:.3+(i%7)*.13,a:.12+(i%6)*.065}));const strands=Array.from({length:42},(_,i)=>({a:i*2.399,phase:i*.47,alpha:.12+(i%7)*.035,tilt:.45+(i%9)*.05}));
function drawCore(){if(!ctx||!w||!h)return;ctx.clearRect(0,0,w,h);ctx.fillStyle='#0a0b0e';ctx.fillRect(0,0,w,h);for(const s of stars){ctx.fillStyle=`rgba(235,239,255,${s.a})`;ctx.beginPath();ctx.arc(s.x*w,s.y*h,s.r,0,Math.PI*2);ctx.fill()}let cx=w/2,cy=h*.50,r=Math.min(w*.24,h*.29,170),pulse=1+.035*Math.sin(t*2);const glow=ctx.createRadialGradient(cx,cy,0,cx,cy,r*2.1);glow.addColorStop(0,'rgba(255,255,255,.30)');glow.addColorStop(.22,'rgba(230,237,255,.13)');glow.addColorStop(.54,'rgba(204,217,255,.035)');glow.addColorStop(1,'rgba(204,217,255,0)');ctx.fillStyle=glow;ctx.fillRect(0,0,w,h);ctx.save();ctx.translate(cx,cy);ctx.globalCompositeOperation='lighter';for(const s of strands){ctx.beginPath();for(let j=0;j<=96;j++){const u=j/96*Math.PI*2,a=u+t*.38+s.phase,rad=r*pulse*(.67+.30*Math.cos(u+s.phase*.7)+.06*Math.sin(u*3+t));const x=Math.cos(a)*rad,y=Math.sin(a)*rad*s.tilt,rot=s.a+t*.12,px=x*Math.cos(rot)-y*Math.sin(rot),py=x*Math.sin(rot)+y*Math.cos(rot);if(j===0)ctx.moveTo(px,py);else ctx.lineTo(px,py)}ctx.strokeStyle=`rgba(235,240,255,${s.alpha})`;ctx.lineWidth=.75;ctx.stroke()}for(let i=0;i<85;i++){const a=i*2.399+t*(.12+i%4*.045),rr=r*(.48+(i%17)/17*.82);ctx.fillStyle=`rgba(235,240,255,${.12+.45*(.5+.5*Math.sin(a+i))})`;ctx.beginPath();ctx.arc(Math.cos(a)*rr,Math.sin(a)*rr*.83,i%9===0?1.3:.6,0,Math.PI*2);ctx.fill()}const core=ctx.createRadialGradient(0,0,0,0,0,r*.8);core.addColorStop(0,'rgba(255,255,255,1)');core.addColorStop(.08,'rgba(255,255,255,.95)');core.addColorStop(.25,'rgba(240,244,255,.35)');core.addColorStop(1,'rgba(240,244,255,0)');ctx.fillStyle=core;ctx.beginPath();ctx.arc(0,0,r*.8,0,Math.PI*2);ctx.fill();ctx.restore()}
function tick(ms){frame=0;if(paused||document.hidden||$('hub').hidden){last=0;return}if(!last||ms-last>=33){t+=last?Math.min((ms-last)/1000,.1)*.55:0;last=ms;drawCore()}frame=requestAnimationFrame(tick)}function syncMotion(){if(frame)cancelAnimationFrame(frame);frame=0;last=0;$('motion').textContent=paused?'Resume motion':'Pause motion';$('motion').setAttribute('aria-pressed',String(paused));if(!paused&&!document.hidden&&!$('hub').hidden)frame=requestAnimationFrame(tick)}function resizeCore(){if($('hub').hidden)return;w=canvas.clientWidth;h=canvas.clientHeight;const dpr=Math.min(devicePixelRatio||1,1.5);canvas.width=w*dpr;canvas.height=h*dpr;ctx?.setTransform(dpr,0,0,dpr,0,0);drawCore();syncMotion()}
$('motion').onclick=()=>{paused=!paused;try{localStorage.setItem('nexus-motion',paused?'paused':'playing')}catch{}syncMotion()};document.addEventListener('visibilitychange',syncMotion);new ResizeObserver(resizeCore).observe(canvas);preference.addEventListener('change',e=>{if(e.matches){paused=true;syncMotion()}});resizeCore();
let authBusy=false;
async function enterApp(me){showSignedIn(me);await api('/health');try{await loadProviders()}catch(e){notice(e.message)}readAuthResult();await loadProjects();ready=true;$('begin').disabled=false;$('nav-chat').disabled=false;$('status').textContent='Local engine ready';show('hub')}
$('auth-toggle').onclick=()=>{authMode=authMode==='login'?'signup':'login';$('auth-submit').textContent=authMode==='login'?'Sign in':'Create account';$('auth-toggle').textContent=authMode==='login'?'Create an account':'Already have an account? Sign in';$('auth-copy').textContent=authMode==='login'?'Sign in to your workspace.':'Create an account on this NEXUS server.';$('auth-password').setAttribute('autocomplete',authMode==='login'?'current-password':'new-password');$('auth-error').textContent=''};
$('auth-form').onsubmit=async e=>{e.preventDefault();if(authBusy)return;authBusy=true;$('auth-error').textContent='';$('auth-submit').disabled=true;try{await enterApp(await authCall(authMode==='login'?'/login':'/signup',{email:$('auth-email').value,password:$('auth-password').value}))}catch(err){$('auth-error').textContent=err.message}finally{authBusy=false;$('auth-submit').disabled=false}};
$('sign-out').onclick=async()=>{try{await authCall('/logout',{});showSignedOut()}catch(e){notice(e.message)}};
$('mcp-token-form').onsubmit=async e=>{e.preventDefault();try{notice('');const created=await api('/mcp-tokens',{name:$('mcp-token-name').value});$('mcp-token-name').value='';$('mcp-token-once').hidden=false;$('mcp-token-once').value=created.token;await loadSecurity()}catch(err){notice(err.message)}};
$('secret-form').onsubmit=async e=>{e.preventDefault();try{notice('');await api('/secrets/'+$('secret-kind').value,{value:$('secret-value').value});$('secret-value').value='';await loadSecurity()}catch(err){notice(err.message)}};
$('secret-clear').onclick=async()=>{try{notice('');await api('/secrets/'+$('secret-kind').value+'/delete',{});$('secret-value').value='';await loadSecurity()}catch(err){notice(err.message)}};
(async()=>{try{await enterApp(await authCall('/me'))}catch(e){showSignedOut();if(!String(e.message||'').startsWith('Sign in required')){$('status').textContent='Connection unavailable';notice('Local backend unavailable. Start the stack and refresh. '+e.message)}}})();
