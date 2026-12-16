const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const dir=path.join(__dirname,'../ui'),html=fs.readFileSync(path.join(dir,'index.html'),'utf8'),js=fs.readFileSync(path.join(dir,'app.js'),'utf8');
class Element{
 constructor(tag='div'){this.tagName=tag;this.children=[];this.value='';this.textContent='';this.hidden=false;this.disabled=false;this.dataset={};this.className='';this.firstChild={textContent:''};this.classList={toggle:()=>{}}}
 append(...v){this.children.push(...v)}
 replaceChildren(...v){this.children=[...v]}
 setAttribute(){} addEventListener(){} focus(){} scrollIntoView(){}
 querySelectorAll(){return []} getContext(){return {setTransform(){}}}
}
const ids={};for(const m of html.matchAll(/id="([^"]+)"/g)){assert(!ids[m[1]],'duplicate ID');ids[m[1]]=new Element();}
for(const m of js.matchAll(/\$\('([^']+)'\)/g))assert(ids[m[1]],'missing ID '+m[1]);
const nav=['chat','memory','tools'].map(view=>Object.assign(new Element('button'),{dataset:{view}}));
const project='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',now='2026-12-16T04:50:00Z', tasks=[],notes=[],proposals=[],calls=[];
const fetch=async (url,opts={})=>{const method=opts.method||'GET',data=opts.body?JSON.parse(opts.body):null;calls.push({url,method,data});let out;
 if(url==='/api/health')out={status:'ok'};
 else if(url==='/api/projects')out=[{id:project,name:'NEXUS Development'}];
 else if(url.endsWith('/history'))out={notes,sessions:[]};
 else if(url.endsWith('/handoffs'))out=[];
 else if(url.endsWith('/proposals'))out=proposals;
 else if(url.endsWith('/tasks')&&method==='POST'){out={id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',status:'queued',created_at:now,submissions:[],...data};tasks.push(out)}
 else if(url.endsWith('/tasks'))out=tasks;
 else if(url.includes('/tasks/')&&url.endsWith('/review')){tasks[0].status='accepted';tasks[0].submissions[0].status='accepted';if(data.remember)notes.push({body:'remembered result',created_at:now});out=tasks[0]}
 else throw Error('unexpected route '+url);
 return {ok:true,json:async()=>JSON.parse(JSON.stringify(out))};
};
const ctx={document:{getElementById:id=>ids[id],createElement:tag=>new Element(tag),querySelectorAll:()=>nav,querySelector:()=>null,addEventListener(){},hidden:false},fetch,navigator:{clipboard:{writeText:async()=>{}}},window:{confirm:()=>true},localStorage:{getItem:()=>null,setItem(){}},matchMedia:()=>({matches:false,addEventListener(){}}),ResizeObserver:class{observe(){}},requestAnimationFrame:()=>1,cancelAnimationFrame(){},setInterval(){},devicePixelRatio:1,console};
vm.createContext(ctx);vm.runInContext(js,ctx);
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function find(root,text){if(root.textContent===text)return root;for(const child of root.children){const f=find(child,text);if(f)return f}}
(async()=>{
 await flush();assert.strictEqual(ids.begin.disabled,false);
 ids.begin.onclick();await flush();
 ids['task-objective'].value='Review NEXUS and suggest a next step';
 await ids['task-form'].onsubmit({preventDefault(){}});
 assert.equal(tasks.length,1);assert.equal(tasks[0].title,'Review NEXUS and suggest a next step');
 assert.equal(tasks[0].objective,'Review NEXUS and suggest a next step');
 tasks[0].status='submitted';tasks[0].submissions=[{id:'cccccccc-cccc-cccc-cccc-cccccccccccc',body:'recommendation',status:'pending',source:'Claude',created_at:now}];
 await ids['refresh-all'].onclick();await flush();
 const approve=find(ids.tasks,'Accept & remember');assert(approve,'expected accept and remember button');await approve.onclick();await flush();
 assert.equal(tasks[0].status,'accepted');assert.equal(notes.length,1);
 assert(calls.some(x=>x.data?.remember===true));
 nav[1].onclick();assert.equal(ids['memory-view'].hidden,false);
 assert.equal(ids['chat-view'].hidden,true);
 nav[2].onclick();assert.equal(ids['tools-view'].hidden,false);
 console.log('Mock DOM: one-prompt queue, task response review, remember request, and tab navigation passed.');
})().catch(e=>{console.error(e);process.exit(1)});
