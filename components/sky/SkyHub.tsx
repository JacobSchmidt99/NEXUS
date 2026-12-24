'use client';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {useSession} from '../session';
import {MemoryModal} from '../Panel';
import Field,{type Spot} from './Field';
import {type Snapshot,type Note,type Options,type Agent,type Orbit,agents,age,author,colors,label,layout,tags,type Coordinates,names,options,title} from './model';

const icons={
 Sky:<><circle cx="5" cy="17" r="2"/><circle cx="11" cy="6" r="2"/><circle cx="19" cy="14" r="2"/><path d="m6 15 4-7m3 0 4 5"/></>,
 Memories:<path d="M4 6h16M4 12h16M4 18h10"/>,
 Agents:<><circle cx="12" cy="12" r="2"/><ellipse cx="12" cy="12" rx="11" ry="5" transform="rotate(-38 12 12)"/><ellipse cx="12" cy="12" rx="11" ry="5" transform="rotate(38 12 12)"/></>,
 Handoffs:<path d="M3 8h17l-4-4m4 12H3l4 4"/>,
 Settings:<><path d="M3 7h11m4 0h3M3 17h3m4 0h11"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></>
};
type Panel=keyof typeof icons;
const defaults={lines:true,names:true,orbits:true,shots:true};
const empty:Note[]=[];
type Entry={id:string;from:string;to:Agent;target?:string;preview:string;status:string;created:string;job:boolean};
function handoffs(data:Snapshot|null){
  const list:Entry[]=[];
  if(!data)return list;
  for(const n of data.notes){
    const raw=tags(n.tags);
    if(raw.includes('handoff-result'))continue;
    for(const to of agents)if(raw.includes('for-'+to)){
      const status=raw.includes('handoff-completed')?'Answered':n.delivery==='sent'?'Delivered':
        n.delivery && n.delivery!=='pending'?'Waiting on you':'Queued';
      list.push({id:n.id,from:n.source,to,target:raw.includes('handoffs')?n.links[0]:n.id,preview:n.preview,status,created:n.created,job:false});
    }
  }
  for(const j of data.jobs){
    const status=({answered:'Answered',manual:'Waiting on you',draft:'Awaiting approval',queued:'Queued',running:'Working',completed:'Answered',
      uncertain:'Check delivery',expired:'Expired',stopping:'Stopping',failed:'Failed',cancelled:'Cancelled'} as Record<string,string>)[j.state]||j.state;
    list.push({id:j.id,from:j.source,to:j.agent,target:j.target,preview:j.preview,status,created:j.created,job:true});
  }
  return list.sort((a,b)=>Date.parse(b.created)-Date.parse(a.created));
}
function Toggle({text,on,change,disabled=false}:{text:string;on:boolean;change:()=>void;disabled?:boolean}){
  return <button className="sk-toggle" role="switch" aria-checked={on} disabled={disabled} onClick={change}>{text}<i/></button>;
}
export default function SkyHub(){
  const {user}=useSession();
  return user?<Sky key={user.id} owner={user.id}/>:null;
}
function Sky({owner}:{owner:string}){
  const {refresh}=useSession();
  const [data,setData]=useState<Snapshot|null>(null), previous=useRef<Snapshot|null>(null);
  const [shots,setShots]=useState<string[]>([]),[panel,setPanel]=useState<Panel>('Sky');
  const [query,setQuery]=useState(''),[tag,setTag]=useState(''),[over,setOver]=useState('');
  const [spot,setSpot]=useState<(Spot&{id:string})|null>(null),[pinned,setPin]=useState(false);
  const [menu,setMenu]=useState(''),[toast,setToast]=useState(''),[error,setError]=useState('');
  const [adding,setAdding]=useState(false),[busy,setBusy]=useState(false),[trash,setTrash]=useState(false);
  const locations=useRef<Spot[]>([]);
  const [listPage,setListPage]=useState(0);
  const key='nexus.sky.'+owner;
  const [opts,setOpts]=useState<Options>(()=>{try{return {...defaults,...JSON.parse(localStorage.getItem(key)||'{}')}}catch{return defaults}});
  const timer=useRef(0),sequence=useRef(0),card=useRef<HTMLElement>(null),rail=useRef<HTMLElement>(null),pop=useRef<HTMLElement>(null);
  const say=useCallback((msg:string)=>{setToast(msg);clearTimeout(timer.current);timer.current=window.setTimeout(()=>setToast(''),4200)},[]);
  const load=useCallback(async (force=false)=>{
    const turn=++sequence.current,old=previous.current;
    try{
      async function read(q:string){
        const r=await fetch('/api/sky'+q,{cache:'no-store'});
        if(r.status===401){previous.current=null;setData(null);void refresh()}
        if(!r.ok)throw Error();
        const p:Snapshot=await r.json();
        if(p.owner!==owner){previous.current=null;setData(null);void refresh();throw Error()}
        return p;
      }
      const next=await read(old&&!force?'?version='+encodeURIComponent(old.version):'');
      if(next.notes===null&&old)next.notes=old.notes;
      let more=next.more;
      while(more && next.notes.length<2000 && sequence.current===turn){
        const cursor=next.notes[next.notes.length-1];
        const page=await read('?'+new URLSearchParams({before:cursor.created,id:cursor.id}));
        if(page.version!==next.version)throw Error();
        next.notes.push(...page.notes);more=page.more;
      }
      if(sequence.current!==turn)return;
      if(old&&old.notes!==next.notes){
        const known=new Set(old.notes.map(n=>n.id));
        const arrived=next.notes.filter(n=>(!old.notes.length||Date.parse(n.created)>=Date.parse(old.notes[0].created))&&!known.has(n.id)&&!old.trash.some(t=>t.id===n.id)&&agents.includes(author(n.source) as Agent));
        if(arrived.length){
          setShots(arrived.map(n=>n.id));say(label(arrived[0].source)+' saved a memory'+(arrived.length>1?' · '+(arrived.length-1)+' more':''));
        }
      }
      previous.current=next;setData(next);setError('');
    }catch{if(sequence.current===turn)setError('Could not refresh the sky.')}
  },[owner,refresh,say]);
  useEffect(()=>{
    let check=0, last=0;
    function poll(){
      window.clearTimeout(check);
      if(document.hidden)return;
      const due=last+60000-Date.now();
      if(due>0){check=window.setTimeout(poll,due);return}
      last=Date.now();void load();
      check=window.setTimeout(poll,60000);
    }
    poll();
    document.addEventListener('visibilitychange',poll);
    return ()=>{sequence.current++;document.removeEventListener('visibilitychange',poll);clearTimeout(check);clearTimeout(timer.current)};
  },[load]);
  const notes=data?.notes||empty;
  const coordinates=useRef<Coordinates>(new Map());
  const sky=useMemo(()=>layout(notes,coordinates.current),[notes]);
  useEffect(()=>{
    if(notes.length)coordinates.current=new Map(sky.points.map(p=>[p.n.id,{x:p.x,y:p.y}]));
  },[sky,notes]);
  const focus=spot?sky.index.get(spot.id)??-1:-1,point=sky.points[focus];
  const active=point?'':over||tag,q=query.toLowerCase().trim();
  const matches=useMemo(()=>sky.points.flatMap((p,i)=>!q||p.search.includes(q)?[i]:[]),[sky,q]);
  const lastPage=Math.max(0,Math.ceil(matches.length/50)-1);
  const current=Math.min(listPage,lastPage);
  const lit=useMemo(()=>point?new Set([focus,...point.keys.flatMap(k=>sky.groups.get(k)||[])]):
    active?new Set(sky.groups.get(active)):q?new Set(matches):null,[sky,focus,point,active,q,matches]);
  useEffect(()=>{if(tag&&!sky.groups.has(tag))setTag('')},[tag,sky]);
  const entries=useMemo(()=>handoffs(data),[data]);
  const summaries=useMemo(()=>notes.filter(n=>n.source==='grok-bot'&&
    tags(n.tags).some(k=>k==='review-done'||k==='review-blocked')),[notes]);
  const waiting=useMemo(()=>entries.some(e=>['Waiting on you','Awaiting approval','Check delivery'].includes(e.status))||
    summaries.some(n=>tags(n.tags).includes('review-blocked')&&!tags(n.tags).includes('handoff-completed')),[entries,summaries]);
  const orbits:Orbit[]=[];
  const people=agents.map(a=>{
    const paused=data?.paused.includes(a);
    const work=entries.find(e=>e.to===a&&e.status==='Working')||entries.find(e=>e.to===a&&['Waiting on you','Awaiting approval','Check delivery'].includes(e.status));
    const status=paused?'Paused':work?work.status==='Working'?'Working':'Waiting on you':'Resting';
    if(!paused&&work?.target)orbits.push({id:work.target,color:colors[a],waiting:status!=='Working'});
    return {a,status,paused,task:!paused&&work?work.preview:status};
  });
  function clear(){setSpot(null);setPin(false);setMenu('')}
  function open(next:Panel){clear();setOver('');setTrash(false);setPanel(next)}
  function select(p:Spot|null){
    if(!p){open('Sky');setTag('');return}
    const n=notes[p.i];if(!n)return;
    setPanel('Sky');setPin(true);setSpot({...p,id:n.id});setMenu('');setOver('');
  }
  function hover(p:Spot|null){
    if(!p){if(!pinned)clear();return}
    if(notes[p.i])setSpot({...p,id:notes[p.i].id});
  }
  function closeCard(){clear();document.querySelector<HTMLCanvasElement>('.sk canvas[tabindex]')?.focus()}
  function closePanel(){
    const activeButton=rail.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    open('Sky');activeButton?.focus();
  }
  useEffect(()=>{
    if(pinned&&!point){setPin(false);setSpot(null)}
    if(pinned&&point)card.current?.focus({preventScroll:true});
  },[pinned,point,menu]);
  useEffect(()=>{if(panel!=='Sky')pop.current?.focus({preventScroll:true})},[panel]);
  useEffect(()=>{
    function escape(e:KeyboardEvent){
      if(e.key!=='Escape')return;
      if(adding){setAdding(false);void load(true)}
      else if(pinned)closeCard();
      else if(panel!=='Sky')closePanel();
      else {clear();setQuery('');setTag('');setOver('')}
    }
    window.addEventListener('keydown',escape);return()=>window.removeEventListener('keydown',escape);
  },[adding,pinned,panel]);
  async function act(action:string,params:Record<string,unknown>,message:string){
    if(busy)return;
    setBusy(true);
    try{
      const res=await fetch('/api/sky',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({owner,action,...params})});
      const result=await res.json();
      if(!res.ok){say(result.error||'Change failed.');return}
      if(action==='trash'||action==='send'||action==='review')closeCard();
      if(action==='trash' && previous.current){
        const updated={...previous.current,notes:previous.current.notes.filter(n=>n.id!==params.id)};
        previous.current=updated;setData(updated);
      }
      if(result.handoff)message=result.handoff.status==='sent'?'Delivered to Grok':result.handoff.manual_prompt||'Check delivery';
      say(message);await load();
    }catch{say('Unable to confirm. Refresh before retrying.')}finally{setBusy(false)}
  }
  function chooseTag(k:string){setTag(tag===k?'':k);setQuery('');setOver('');open('Sky')}
  function tagList(){return sky.figures.map(f=><button key={f.key} aria-pressed={tag===f.key}
    onMouseEnter={()=>{if(!pinned)setOver(f.key)}} onMouseLeave={()=>setOver('')} onFocus={()=>setOver(f.key)} onBlur={()=>setOver('')}
    onClick={()=>chooseTag(f.key)}><i/>{f.key} <small>{f.members.length}</small></button>)}
  const position=spot?{left:Math.max(12,Math.min(window.innerWidth-350,spot.x+360>window.innerWidth?spot.x-350:spot.x+18)),
    top:Math.max(12,Math.min(window.innerHeight-400,spot.y-92))}:{};
  return <>
  <main className="sk">
    <Field sky={sky} lit={lit} focus={focus} tag={active} opts={opts} orbits={orbits} shots={shots} pinned={pinned}
      select={select} hover={hover} locations={locations}/>
    <header><b>NEXUS</b><span>{data?data.total+' memories · '+sky.groups.size+' constellations':'Looking for memories…'}{data&&data.total>notes.length&&<a href="/brain">+{data.total-notes.length} older</a>}</span>
      <label><span role="status">{q?matches.length?matches.length+' matches':'No matches':''}</span>
        <input type="search" placeholder="Find a star" aria-label="Find a star" value={query} onChange={e=>{clear();setTag('');setOver('');setListPage(0);setQuery(e.target.value)}}
          onKeyDown={e=>{if(e.key==='Enter'&&matches.length)select(locations.current[matches[0]]??null)}}/>
      </label>
    </header>
    <nav ref={rail} className="sk-rail" aria-label="Sections">
      {(Object.keys(icons) as Panel[]).map(k=><button key={k} aria-pressed={panel===k} title={k} aria-label={waiting&&k==='Handoffs'?'Handoffs, needs attention':k}
        onClick={()=>{open(panel===k?'Sky':k);if(k==='Sky'){setTag('');setQuery('')}}}>
        <svg viewBox="0 0 24 24" aria-hidden="true">{icons[k]}</svg>{waiting&&k==='Handoffs'&&<i aria-hidden="true"/>}
      </button>)}
    </nav>
    {panel==='Sky'&&<>
      <nav className="sk-tags" aria-label="Constellations">{sky.groups.size>0&&<h3>Constellations</h3>}{tagList()}</nav>
      <section className="sk-people" aria-label="Agents">{people.map(({a,task})=><button key={a} onClick={()=>open('Agents')}>
        <i style={{background:colors[a]}}/>{names[a]} <small>{task}</small></button>)}</section>
      <div className="sk-hint">{pinned?'Esc to release the star':active?'Select the constellation again to release':q?'Enter to open the first match':'Hover to trace connections · Click to open'}</div>
    </>}
    {error?<div className="sk-empty" role="alert">{error} <button onClick={()=>void load(true)}>Retry</button></div>:
      data&&!notes.length&&panel==='Sky'&&<div className="sk-empty"><h2>Your sky is empty</h2><button onClick={()=>setAdding(true)}>Add your first memory</button></div>}
    {panel!=='Sky'&&<aside ref={pop} tabIndex={-1} aria-label={panel} className="sk-panel">
      <div className="sk-top"><h2>{trash?'Trash':panel}</h2><button aria-label="Close panel" onClick={closePanel}>×</button></div>
      {panel==='Memories'&&<>
        <a href="/brain">All memories (list)</a>
        {data&&data.total>notes.length&&<p>The sky shows the newest {notes.length} memories. Search the complete history in the list.</p>}
        <div className="sk-actions"><button onClick={()=>setTrash(!trash)}>{trash?'Back to memories':'Trash · '+data?.trash.length}</button>
          <button onClick={()=>setAdding(true)}>＋ Add memory</button></div>
        {trash?<><p>Restore memories within 30 days.</p>{data?.trash.map(t=><article key={t.id}>{t.title}
          <p>Expires {new Date(t.expires).toLocaleDateString()}</p><button disabled={busy} onClick={()=>act('restore',{id:t.id},'Memory restored')}>Restore</button></article>)}</>:
        <><details className="sk-mobile"><summary>Constellations</summary><div className="sk-tags">{tagList()}</div></details>
        {!matches.length&&<p>{q?'No matches':'No memories yet.'}</p>}
        {matches.slice(current*50,current*50+50).map(i=>{
          const p=sky.points[i];
          return <div key={p.n.id}>
            <button className="sk-row" onClick={()=>select(locations.current[i]??null)}>
              {p.caption}<small>{label(p.n.source)} · {age(p.n.created)}</small><small>{p.keys.join(' · ')}</small>
            </button>
            <a className="sk-edit" href={'/brain?note='+encodeURIComponent(p.n.id)}>Open full memory / Edit</a>
          </div>
        })}
        {lastPage>0&&<nav className="sk-pages" aria-label="Memory pages">
          <button disabled={!current} onClick={()=>{setListPage(current-1);pop.current?.scrollTo(0,0)}}>Previous</button>
          {current+1} / {lastPage+1}
          <button disabled={current===lastPage} onClick={()=>{setListPage(current+1);pop.current?.scrollTo(0,0)}}>Next</button>
        </nav>}</>}

      </>}
      {panel==='Agents'&&<>
        <p>{data?.live?'Live dispatcher enabled.':'Live dispatcher off. Allowing a route here does not enable the server.'} The Windows runner checks in every 60 seconds while idle. After 180 seconds offline, new reviews need a manual prompt.</p>
        {people.map(({a,status,paused,task})=><article key={a}><strong style={{color:colors[a]}}>{names[a]}</strong> · {status}
          {task!==status&&<p>{task.slice(0,150)}</p>}
          {a==='codex'&&data?.live&&!data.online&&!paused&&status==='Resting'&&<p>Runner offline. Ask ChatGPT manually.</p>}
          <Toggle text={a==='chatgpt'?'Allow requests from ChatGPT':'Allow '+names[a]+' dispatch'} on={!paused} disabled={busy||!data} change={()=>act('pause',{agent:a,paused:!paused},names[a]+(paused?' allowed':' paused'))}/></article>)}
        <p>Pausing stops new automatic dispatches. Existing runs can finish. Grok uses its own tagged delivery route. ChatGPT can request work on configured routes. Tagged notes for ChatGPT need manual pickup.</p>
      </>}
      {panel==='Handoffs'&&<>
        <p>Queued notes are available to the recipient in NEXUS. A tag alone does not confirm delivery.</p>
        {summaries.filter((n,i)=>i<5||(tags(n.tags).includes('review-blocked')&&!tags(n.tags).includes('handoff-completed'))).map(n=>
          <article key={n.id}><strong>{tags(n.tags).includes('review-blocked')?'Review blocked':'Review finished'}</strong>
            <small>{age(n.created)}</small><p>{n.preview.slice(0,190)}</p>
            <a href={'/brain?note='+encodeURIComponent(n.id)}>Read summary</a>
            {tags(n.tags).includes('review-blocked')&&!tags(n.tags).includes('handoff-completed')&&
              <button disabled={busy} onClick={()=>act('answered',{id:n.id},'Acknowledged')}>Acknowledge</button>}</article>)}
        {!summaries.length&&!entries.length&&<p>No active handoffs.</p>}
        {entries.map(e=><article key={e.id+e.to} className={e.status==='Waiting on you'?'sk-wait':''}>
          <strong>{label(e.from)} → {names[e.to]}</strong><small>{e.status} · {age(e.created)}</small>
          <p>{e.preview.slice(0,190)}</p>
          {e.status==='Waiting on you'&&<p>Ask {e.to==='codex'?'ChatGPT':names[e.to]} manually. Check for an existing reply first.</p>}
          {(e.status==='Waiting on you'||!e.job&&e.status!=='Answered')&&<button disabled={busy} onClick={()=>act('answered',{id:e.id,job:e.job},'Marked answered')}>Mark answered</button>}
        </article>)}
      </>}
      {panel==='Settings'&&<>
        <h3>Display</h3>
        {(Object.keys(options) as (keyof Options)[]).map(k=><Toggle key={k} text={options[k]} on={opts[k]} change={()=>{
          const next={...opts,[k]:!opts[k]};setOpts(next);try{localStorage.setItem(key,JSON.stringify(next))}catch{say('Changes apply to this visit only.')}
        }}/>)}
        <h3>Privacy</h3><p>Daylight food, workouts and goals stay on your phone. Keep private details out of shared notes. Resetting your password disconnects linked memory clients and pauses automatic dispatch.</p>
        <div className="sk-actions"><a href="/connect">Connections</a><button onClick={()=>void fetch('/api/auth/logout',{method:'POST'}).then(refresh)}>Sign out</button></div>
      </>}
    </aside>}
    {point&&<section className={'sk-card '+(pinned?'pinned':'')} style={position} ref={card} tabIndex={-1}
      role={pinned?'dialog':'tooltip'} aria-label={point.caption}>
      <div className="sk-top"><small>{point.keys.join(' · ')||'Untagged'}</small>{pinned&&<button onClick={closeCard} aria-label="Close memory">×</button>}</div>
      <h2>{point.caption}</h2><p>{point.n.preview}</p>
      <small>{label(point.n.source)} · {age(point.n.created)} · {Math.max(0,(lit?.size||1)-1)} related</small>
      {pinned&&<div className="sk-actions">
        {!menu?<><a className="sk-edit" href={'/brain?note='+encodeURIComponent(point.n.id)}>Open full memory / Edit</a><button onClick={()=>setMenu('send')}>Send to agent</button>
          <button onClick={async()=>{const id='id:'+point.n.id;try{await navigator.clipboard.writeText(id);say('Memory ID copied')}catch{say(id)}}}>Copy ID</button>
          <button className="sk-red" onClick={()=>setMenu('trash')}>Delete</button></>:
        menu==='send'?<>
          {author(point.n.source)!=='grok'&&<span>Choosing Grok can notify it immediately when its webhook is enabled.</span>}
          {data?.reviewEnabled&&point.n.project==='nexus'&&<>
            <span>One review per brief. Up to three read-only Codex runs use your allowance.</span>
            <button disabled={busy||!data.online||!data.live||data.paused.includes('grok')||data.paused.includes('codex')}
              onClick={()=>act('review',{id:point.n.id},'Check Handoffs for delivery')}>
              {data.online?'Start Grok + Codex review':'Review offline · ask ChatGPT manually'}
            </button>
          </>}
          {agents.filter(a=>a!=='codex' &&a!==author(point.n.source)).map(a=><button key={a} disabled={busy}
          onClick={()=>act('send',{agent:a,id:point.n.id},'Queued for '+names[a])}>{names[a]}</button>)}<button onClick={()=>setMenu('')}>Back</button></>:
        <><span>Move this memory to Trash for all agents? You have 30 days to restore it.</span><button onClick={()=>setMenu('')}>Keep it</button>
          <button className="sk-red" disabled={busy} onClick={()=>act('trash',{id:point.n.id},'Moved to Trash · Restore in Memories')}>Delete</button></>}
      </div>}
    </section>}
    <span className="sk-sr" aria-live="polite">{point?.caption}</span>
    <div role="status" className="sk-toast">{toast}</div>
  </main>
  <MemoryModal open={adding} onClose={()=>{setAdding(false);void load(true)}}/>
  </>;
}
