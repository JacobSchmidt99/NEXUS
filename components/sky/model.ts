export const names={claude:'Claude',chatgpt:'ChatGPT',grok:'Grok',codex:'Codex'};
export type Agent=keyof typeof names;
export const agents=Object.keys(names) as Agent[];
export const colors={claude:'#F5A97F',chatgpt:'#7FE0C6',grok:'#B9A6FF',codex:'#8CCBF5'};
export type Note={id:string;created:string;preview:string;tags:string;links:string[];source:string;project:string;delivery?:string};
export type Job={id:string;agent:Agent;source:string;preview:string;state:string;target?:string;created:string};
export type Handoff={request_id:string;recipient:Agent;preview:string;state:string;sent_at:string;started_at:string|null;done_at:string|null;blocked_at:string|null};
export type Snapshot={total:number;notes:Note[];jobs:Job[];handoffs:Handoff[];trash:{id:string;title:string;expires:string}[];paused:Agent[];version:string;owner:string;more:boolean;online:boolean;live:boolean};
export type Orbit={id:string;color:string;waiting:boolean};
export const options={lines:'Constellation lines',names:'Constellation names',orbits:'Agent orbits',shots:'Shooting stars'};
export type Options=Record<keyof typeof options,boolean>;
export const author=(s:string)=>s.toLowerCase().replace(/-bot$/,'');
export const label=(s:string)=>names[author(s) as Agent]|| (s==='manual'?'You':s);
export function age(t:string){
  const minutes=(Date.now()-Date.parse(t))/60000;
  return minutes<1?'just now':minutes<60?Math.floor(minutes)+'m ago':minutes<1440?Math.floor(minutes/60)+'h ago':Math.floor(minutes/1440)+'d ago';
}
export function tags(s:string){
  return [...new Set(s.split(',').map(t=>t.normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/g,'-')
    .replace(/^chat-gpt$/,'chatgpt').replace(/^hand-?offs?$/,'handoffs')).filter(Boolean))];
}
export function title(n:Note){return n.preview.trim().split(/\n|\s\|\s/)[0].slice(0,72)||'Untitled memory'}
export function hash(s:string){
  let h=2166136261;
  for(const ch of s) h=Math.imul(h^ch.charCodeAt(0),16777619);
  return (h>>>0)/4294967296;
}
type Pair=[number,number];
export type Coordinates = Map<string,{x:number;y:number}>;
export function topics(raw:string){
  return tags(raw).filter(t=>!(/^(?:for-|handoff|pr-\d+$|review-requested$)|-result$/.test(t)));
}
// Mix the final bits too: sequential IDs and numbered tags otherwise land side by side.
function sample(seed:string){
  let n=hash(seed)*4294967296;
  n=Math.imul(n^(n>>>16),0x7feb352d);
  n=Math.imul(n^(n>>>15),0x846ca68b);
  return ((n^(n>>>16))>>>0)/4294967296;
}

type Position={x:number;y:number};
function reserveSpace(points:Position[],fixed:boolean[]){
  // Coordinates are fractions of the sky radius. Reserve cached positions first.
  const gap=Math.min(.24,1.08/Math.sqrt(points.length||1));
  const grid=new Map<number,Position[]>();
  const cell=(x:number,y:number)=>Math.floor(x/gap)+Math.floor(y/gap)*100000;
  function add(p:Position){
    const key=cell(p.x,p.y);
    if(!grid.has(key))grid.set(key,[]);
    grid.get(key)!.push(p);
  }
  function free(x:number,y:number){
    if(x*x+y*y>1)return false;
    const key=cell(x,y);
    for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++){
      const near=grid.get(key+a+b*100000);
      if(near?.some(q=>(x-q.x)**2+(y-q.y)**2<gap*gap))return false;
    }
    return true;
  }
  points.forEach((p,i)=>{if(fixed[i])add(p)});
  points.forEach((p,i)=>{
    if(fixed[i])return;
    // Search outwards from the preferred topic position on a golden-angle spiral.
    const angle=Math.atan2(p.y,p.x);
    for(let step=0;step<=points.length*5;step++){
      const r=gap*Math.sqrt(step),t=angle+step*2.39996323;
      const x=p.x+r*Math.cos(t),y=p.y+r*Math.sin(t);
      if(free(x,y)){p.x=x;p.y=y;break}
    }
    add(p);
  });
}

export function layout(notes:Note[], prior:Coordinates=new Map(), now=Date.now()){
  const groups=new Map<string,number[]>(),index=new Map(notes.map((n,i)=>[n.id,i]));
  const points=notes.map((n,i)=>{
    const keys=topics(n.tags), phase=hash(n.id)*Math.PI*2;
    for(const key of keys){
      if(!groups.has(key)) groups.set(key,[]);
      groups.get(key)!.push(i);
    }
    return {n,keys,phase,x:0,y:0,
      ax:0,ay:0,degree:0,mag:0,caption:title(n),search:(n.preview+' '+keys.join(' ')).toLowerCase()};
  });
  const keys=[...groups.keys()].sort(), links:Pair[]=[];
  const fixed=points.map(p=>prior.has(p.n.id));
  const anchors=new Map(keys.map(key=>{
    const size=groups.get(key)!.length;
    const share=(size-1)/Math.max(1,points.length-1);
    const angle=sample('topic:'+key)*Math.PI*2;
    const radius=(.35+.4*sample('radius:'+key))*(1-share);
    return [key,{x:radius*Math.cos(angle),y:radius*Math.sin(angle),share,
      weight:(1-share)/Math.sqrt(size)}];
  }));
  for(const [i,p] of points.entries()){
    for(const id of p.n.links){
      const j=index.get(id);
      if(j!==undefined && j!==i){links.push([i,j]);p.degree++;points[j].degree++}
    }
    const old=prior.get(p.n.id);
    if(old){p.x=old.x;p.y=old.y;continue}
    // Secondary topics split broad groups. A universal tag remains searchable
    // but has no pull, so notes without a narrower topic can fill the disk.
    let weight=0,share=0;
    for(const key of p.keys){
      const a=anchors.get(key)!;
      p.ax+=a.x*a.weight;p.ay+=a.y*a.weight;
      share+=a.share*a.weight;weight+=a.weight;
    }
    if(weight){p.ax/=weight;p.ay/=weight;share/=weight}
    else share=1;
    const spread=Math.min(1-Math.hypot(p.ax,p.ay),.14+.84*Math.sqrt(share));
    const angle=sample('angle:'+p.n.id)*Math.PI*2;
    const r=spread*Math.sqrt(sample('distance:'+p.n.id));
    p.x=p.ax+r*Math.cos(angle);p.y=p.ay+r*Math.sin(angle);
  }
  for(const [i,j] of links){
    const p=points[i],q=points[j],f=.18/Math.max(1,p.degree,q.degree);
    const dx=(q.x-p.x)*f,dy=(q.y-p.y)*f;
    if(!fixed[i]){p.x+=dx;p.y+=dy}
    if(!fixed[j]){q.x-=dx;q.y-=dy}
  }
  if(!fixed.every(Boolean))reserveSpace(points,fixed);
  points.forEach(p=>{
    const ageDays=Math.max(0,(now-Date.parse(p.n.created))/86400000)||0;
    p.mag=Math.min(1,.13+.37*hash('m'+p.n.id)+.32/(1+ageDays/14)+.17*Math.log2(1+p.degree));
  });
  const figures=keys.map(key=>{
    const members=groups.get(key)!;
    const top=members.slice().sort((a,b)=>points[b].mag-points[a].mag).slice(0,8);
    const edges:Pair[]=[], tree=[top.shift()!];
    while(top.length){
      let d=Infinity,u=0,v=0;
      for(const a of tree)top.forEach((b,j)=>{
        const dist=(points[a].x-points[b].x)**2+(points[a].y-points[b].y)**2;
        if(dist<d){d=dist;u=a;v=j}
      });
      const b=top.splice(v,1)[0];tree.push(b);edges.push([u,b]);
    }
    return {key,members,tree,edges};
  });
  return {points,groups,links,index,figures};
}
export type Sky=ReturnType<typeof layout>;
