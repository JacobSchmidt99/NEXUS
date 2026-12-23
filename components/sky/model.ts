export const names={claude:'Claude',chatgpt:'ChatGPT',grok:'Grok',codex:'Codex'};
export type Agent=keyof typeof names;
export const agents=Object.keys(names) as Agent[];
export const colors={claude:'#F5A97F',chatgpt:'#7FE0C6',grok:'#B9A6FF',codex:'#8CCBF5'};
export type Note={id:string;created:string;preview:string;tags:string;links:string[];source:string;project:string;delivery?:string};
export type Job={id:string;agent:Agent;source:string;preview:string;state:string;target?:string;created:string};
export type Snapshot={notes:Note[];jobs:Job[];trash:{id:string;title:string;expires:string}[];paused:Agent[];version:string;owner:string;more:boolean;online:boolean;live:boolean};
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
export function layout(notes:Note[]){
  const groups=new Map<string,number[]>(),index=new Map(notes.map((n,i)=>[n.id,i]));
  const points=notes.map((n,i)=>{
    const keys=tags(n.tags), phase=hash(n.id)*Math.PI*2;
    for(const key of keys){
      if(!groups.has(key)) groups.set(key,[]);
      groups.get(key)!.push(i);
    }
    return {n,keys,phase,x:Math.cos(phase)*hash('x'+n.id),y:Math.sin(phase)*hash('y'+n.id),
      ax:0,ay:0,degree:0,mag:0,caption:title(n),search:(n.preview+' '+n.tags+' '+keys.join(' ')).toLowerCase()};
  });
  const keys=[...groups.keys()].sort(), links:Pair[]=[];
  keys.forEach((k,a)=>{
    const angle=a*2*Math.PI/keys.length-1.57;
    for(const i of groups.get(k)!){
      const p=points[i];
      p.ax+=Math.cos(angle)*.69/p.keys.length;
      p.ay+=Math.sin(angle)*.69/p.keys.length;
    }
  });
  for(const [i,p] of points.entries()){
    for(const id of p.n.links){
      const j=index.get(id);
      if(j!==undefined && j!==i){links.push([i,j]);p.degree++;points[j].degree++}
    }
    p.x=p.ax+.44*p.x;p.y=p.ay+.44*p.y;
  }
  const gap=Math.min(.29,1.85/Math.sqrt(Math.max(points.length,1)));
  // Nearby repulsion only. Stable initial offsets avoid jitter on reload.
  for(let pass=0;pass<38;pass++){
    const grid=new Map<number,typeof points>();
    for(const p of points){
      p.x+=(p.ax-p.x)*.022;p.y+=(p.ay-p.y)*.022;
      const cell=Math.floor(p.x/gap)+Math.floor(p.y/gap)*100000;
      for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++){
        const others=grid.get(cell+a+b*100000);
        if(!others) continue;
        for(const q of others){
          const dx=p.x-q.x,dy=p.y-q.y,d=Math.sqrt(dx*dx+dy*dy)||.0001;
          if(d>=gap)continue;
          const f=(gap-d)*.37/d;
          p.x+=dx*f;q.x-=dx*f;p.y+=dy*f;q.y-=dy*f;
        }
      }
      if(!grid.has(cell))grid.set(cell,[]);
      grid.get(cell)!.push(p);
    }
    for(const [i,j] of links){
      const p=points[i],q=points[j],f=.018/Math.max(1,p.degree,q.degree);
      const dx=(q.x-p.x)*f,dy=(q.y-p.y)*f;
      p.x+=dx;p.y+=dy;q.x-=dx;q.y-=dy;
    }
  }
  const radius=points.reduce((r,p)=>Math.max(r,Math.hypot(p.x,p.y)),.9);
  points.forEach((p,i)=>{
    p.x/=radius;p.y/=radius;
    p.mag=Math.min(1,.13+.37*hash('m'+p.n.id)+.32*(1-i/points.length)**4+.17*Math.log2(1+p.degree));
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
