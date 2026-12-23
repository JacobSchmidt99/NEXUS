'use client';
import {useEffect,useRef} from 'react';
import {type Sky,type Options,type Orbit} from './model';

export type Spot={i:number;x:number;y:number};
type Props={sky:Sky;lit:Set<number>|null;focus:number;tag:string;opts:Options;orbits:Orbit[];
  shots:string[];pinned:boolean;hover:(p:Spot|null)=>void;select:(p:Spot|null)=>void;locations:{current:Spot[]}};
const tau=Math.PI*2, gold='#ead7a8';
export default function Field(props:Props){
  const canvas=useRef<HTMLCanvasElement>(null);
  const state=useRef(props),wake=useRef(()=>{});
  useEffect(()=>{state.current=props;wake.current()});
  useEffect(()=>{
    const el=canvas.current!, c=el.getContext('2d')!,bg=document.createElement('canvas');
    bg.setAttribute('aria-hidden','true');
    bg.style.pointerEvents='none';
    el.before(bg);
    const still=matchMedia('(prefers-reduced-motion: reduce)');
    // Separate composited star layers animate without rebuilding 1,000 paths per frame.
    let iDelay=0;
    const layers=Array.from({length:4},()=>{
      const node=document.createElement('canvas');
      node.setAttribute('aria-hidden','true');
      node.style.pointerEvents='none';
      node.className='sk-depth';node.style.animationDelay=(-iDelay++*1.1)+'s';
      el.after(node);
      return {node,ctx:node.getContext('2d')!,dx:0,dy:0};
    });
    const activity=document.createElement('canvas'),fx=activity.getContext('2d')!;
    activity.setAttribute('aria-hidden','true');activity.style.pointerEvents='none';
    el.after(activity);
    let dirty=true,baseReady=false,finishing=false,from:Set<number>|null=null;
    let w=0,h=0,d=1,frame=0,mx=0,my=0,start=0,prev:Props|undefined,shotTime=0;
    let positions:Spot[]=[],exit:{x:number;y:number;at:number}[]=[];
    const sprites=new Map<string,HTMLCanvasElement>();
    function glow(x:number,y:number,r:number,color:string,ctx=c){
      let tile=sprites.get(color);
      if(!tile){
        tile=document.createElement('canvas');tile.width=tile.height=64;
        const ctx=tile.getContext('2d')!,g=ctx.createRadialGradient(32,32,0,32,32,32);
        g.addColorStop(0,color+'bc');g.addColorStop(.28,color+'42');g.addColorStop(1,color+'00');
        ctx.fillStyle=g;ctx.fillRect(0,0,64,64);sprites.set(color,tile);
      }
      ctx.drawImage(tile,x-r,y-r,r*2,r*2);
    }
    function resize(){
      w=el.clientWidth;h=el.clientHeight;d=Math.min(devicePixelRatio||1,2);
      bg.width=el.width=Math.round(w*d);bg.height=el.height=Math.round(h*d);
      activity.width=el.width;activity.height=el.height;
      fx.setTransform(d,0,0,d,0,0);
      c.setTransform(d,0,0,d,0,0);
      const b=bg.getContext('2d')!;b.scale(d,d);
      b.fillStyle='#04050a';b.fillRect(0,0,w,h);
      let seed=313;
      function rnd(){seed=seed*16807%2147483647;return seed/2147483647}
      for(let i=0;i<7;i++){
        const x=w*(i?.29+rnd()*.49:.54),y=h*(i?.23+rnd()*.56:.52);
        const g=b.createRadialGradient(x,y,0,x,y,Math.min(w,h)*(i?.32:.73));
        g.addColorStop(0,i?['#6555ad13','#466eae16','#548cae0e'][i%3]:'#0a0c15');g.addColorStop(1,'#07091300');
        b.fillStyle=g;b.fillRect(0,0,w,h);
      }
      for(let i=0;i<900;i++){
        b.fillStyle='rgba(202,215,243,'+(.09+rnd()*.4)+')';
        const r=.4+rnd()*.9;b.fillRect(rnd()*w,rnd()*h,r,r);
      }

      dirty=true;
      schedule();
    }
    function schedule(){if(!frame)frame=requestAnimationFrame(draw)}
    function draw(now:number){
      frame=0;
      const s=state.current,{sky,lit,opts}=s,{points,figures,index}=sky;
      const mobile=w<760||h<540,off=still.matches,t=off?0:now/1000;
      if(s.focus!==prev?.focus||s.tag!==prev?.tag||s.lit!==prev?.lit){start=now;from=prev?.lit??null;dirty=true}
      if(s.sky!==prev?.sky)dirty=true;
      if(dirty||s.opts!==prev?.opts||off)baseReady=false;
      if(prev && prev.sky!==sky && !off){
        prev.sky.points.forEach((p,i)=>{if(!index.has(p.n.id)&&positions[i])exit.push({...positions[i],at:now})});
      }
      if(s.shots!==prev?.shots)shotTime=off?-2000:now;
      prev=s;
      const fade=off?1:Math.min(1,(now-start)/300);
      if(finishing||fade<1 && (from||lit))dirty=true;
      finishing=fade<1 && !!(from||lit);

      if(fade===1 && from){from=null;dirty=true}
      const rx=mobile?w*.435:Math.min(w*.305,h*.51),ry=Math.min(h*(mobile?.31:.394),rx);
      const cx=w*(mobile?.5:.555),cy=h*(mobile?.515:.53);
      c.globalAlpha=1;
      const left=Math.floor(cx-rx-32),top=Math.floor(cy-ry-32);
      layers.forEach((layer,i)=>{
        const depth=(i+1)*.25;
        layer.dx=off?0:mx*depth*10;
        layer.dy=off?0:my*depth*10;
        layer.node.style.transform='translate3d('+layer.dx+'px,'+layer.dy+'px,0)';
        if(!dirty)return;
        const width=Math.ceil(2*rx+64),height=Math.ceil(2*ry+64);
        Object.assign(layer.node.style,{left:left+'px',top:top+'px',width:width+'px',height:height+'px'});
        if(layer.node.width!==Math.floor(width*d)||layer.node.height!==Math.floor(height*d)){
          layer.node.width=width*d;layer.node.height=height*d;
        }
        layer.ctx.setTransform(d,0,0,d,-left*d,-top*d);
        layer.ctx.clearRect(left,top,width,height);
      });
      if(positions.length!==points.length)positions=points.map((_,i)=>({i,x:0,y:0}));
      points.forEach((p,i)=>{
        const layer=layers[Math.min(3,Math.floor(p.mag*4))];
        positions[i].x=cx+rx*p.x+layer.dx;
        positions[i].y=cy+ry*p.y+layer.dy;
      });
      s.locations.current=positions;
      // Skip painting idle paths while the GPU animates the star layers.
      // Repaint for pointer parallax, focus transitions, live work and arrivals.
      if(!baseReady){
      baseReady=!off&&now-start>750;
      c.clearRect(0,0,w,h);
      function edge(a:number,b:number,k=1){
        const u=positions[a],v=positions[b];
        c.moveTo(u.x,u.y);c.lineTo(u.x+(v.x-u.x)*k,u.y+(v.y-u.y)*k);
      }
      if(opts.lines){
        c.globalAlpha=lit?1-.87*fade:1;c.lineWidth=.7;
        c.strokeStyle='#cdd4e812';c.beginPath();for(const [a,b] of sky.links)edge(a,b);c.stroke();
        c.strokeStyle='#cdd4e838';c.beginPath();for(const f of figures)for(const [a,b] of f.edges)edge(a,b);c.stroke();
        if(lit){
          c.strokeStyle=gold;c.globalAlpha=.85*fade;c.lineWidth=1.05;c.beginPath();
          for(const f of figures){
            if(s.focus>=0&&!points[s.focus]?.keys.includes(f.key)||s.tag&&s.tag!==f.key)continue;
            f.edges.forEach(([a,b],i)=>{
              if(lit.has(a)&&lit.has(b))edge(a,b,off?1:Math.min(1,Math.max(0,((now-start)/700*1.7-i*.11))));
            });
          }
          c.stroke();
        }
      }
      const boxes:number[][]=[];
      function caption(text:string,x:number,y:number,alpha:number){
        const width=c.measureText(text).width+10;
        if(x-width/2<3||x+width/2>w-3||boxes.some(([a,b,l])=>Math.abs(a-x)<(width+l)/2&&Math.abs(b-y)<15))return;
        boxes.push([x,y,width]);c.globalAlpha=alpha;c.fillText(text,x,y);
      }
      c.textAlign='center';c.font='10px Inter, sans-serif';c.fillStyle=lit?gold:'#a3b2cf';
      if(opts.names)for(const f of figures){
        if((lit&&f.key!==s.tag)||(!lit&&f.tree.length===1)||boxes.length>(mobile?10:55))continue;
        let x=0,y=0;for(const i of f.tree){x+=positions[i].x;y+=positions[i].y}
        caption(f.key.toUpperCase().split('').join(' '),x/f.tree.length,y/f.tree.length-15,lit?.96:.43);
      }
      if(dirty)for(let i=0;i<points.length;i++){
        const p=points[i],on=lit?.has(i),hot=s.focus===i;
        const ctx=layers[Math.min(3,Math.floor(p.mag*4))].ctx;
        const x=cx+rx*p.x,y=cy+ry*p.y;
        const color=on?gold:p.phase<2?'#ffeacd':p.phase<4?'#c1d6ff':'#f4f7ff';
        const r=(.8+2.2*p.mag)*(hot?1.65:on?1.22:1);
        const oldAlpha=from&&!from.has(i)?.13:1;
        const nextAlpha=lit&&!on?.13:1;
        ctx.globalAlpha=oldAlpha+(nextAlpha-oldAlpha)*fade;
        if(p.mag>.62||on)glow(x,y,r*4,color,ctx);
        ctx.fillStyle=color;
        if(p.mag>.78||hot){ctx.fillRect(x-.38,y-r*2.6,.76,r*5.2);ctx.fillRect(x-r*2.6,y-.38,r*5.2,.76)}
        ctx.beginPath();ctx.arc(x,y,r,0,tau);ctx.fill();
      }
      dirty=false;
      if(lit&&!mobile){c.fillStyle=gold;c.font='11px Inter, sans-serif';
        for(const i of lit){if(boxes.length>9)break;
          if(i!==s.focus)caption(points[i].caption.slice(0,27),positions[i].x,positions[i].y-13,.88);
        }
      }
      }
      fx.clearRect(0,0,w,h);
      function ring(x:number,y:number,r:number,color:string){
        fx.lineWidth=1;fx.strokeStyle=color;fx.beginPath();fx.arc(x,y,r,0,tau);fx.stroke();
      }
      if(opts.orbits&&!off)s.orbits.forEach(({id,color,waiting},a)=>{
        const i=index.get(id);if(i===undefined)return;
        const {x,y}=positions[i],r=12+a*3;
        fx.globalAlpha=waiting?.6+.3*Math.sin(t*2):.28;
        if(waiting)fx.setLineDash([3,3]);ring(x,y,r,color);fx.setLineDash([]);
        if(!waiting){
          const u=x+r*Math.cos(t+a),v=y+r*Math.sin(t+a);
          fx.globalAlpha=1;glow(u,v,11,color,fx);fx.fillStyle=color;fx.beginPath();fx.arc(u,v,3,0,tau);fx.fill();
        }
      });
      if(!off&&opts.shots&&now-shotTime<1650)for(const id of s.shots){
        const i=index.get(id);if(i===undefined)continue;
        const {x,y}=positions[i],k=(now-shotTime)/1000;
        fx.globalAlpha=1;
        if(k<1){
          const u=x+360*(1-k),v=y-260*(1-k);
          const g=fx.createLinearGradient(u,v,u+92,v-66);g.addColorStop(0,'white');g.addColorStop(1,'#ffffff00');
          fx.strokeStyle=g;fx.lineWidth=1.7;fx.beginPath();fx.moveTo(u,v);fx.lineTo(u+92,v-66);fx.stroke();glow(u,v,12,'#ffffff',fx);
        }else {fx.globalAlpha=Math.max(0,1-(k-1)/.65);ring(x,y,45*(k-1),gold)}
      }
      exit=exit.filter(p=>!off&&now-p.at<800);
      for(const p of exit){const k=(now-p.at)/800;fx.globalAlpha=1-k;glow(p.x,p.y,14+24*k,gold,fx)}
      fx.globalAlpha=1;
      const animatedOrbit=opts.orbits&&s.orbits.some(o=>index.has(o.id));
      const incoming=opts.shots&&s.shots.length>0&&now-shotTime<1650;
      if(!off&&!document.hidden&&(animatedOrbit||incoming||exit.length||now-start<780))schedule();
    }
    function hit(e:PointerEvent|MouseEvent){
      let nearest:Spot|null=null,dist=18;
      for(const p of positions){const r=Math.hypot(e.clientX-p.x,e.clientY-p.y);if(r<dist){nearest=p;dist=r}}
      return nearest;
    }
    function move(e:PointerEvent){
      if(!still.matches&&!state.current.pinned){schedule();baseReady=false;mx=e.clientX/w*2-1;my=e.clientY/h*2-1;}
      if(e.pointerType==='touch')return;
      const p=hit(e);el.style.cursor=p?'pointer':'default';
      if(!state.current.pinned && (p?.i??-1)!==state.current.focus)state.current.hover(p?{...p}:null);
    }
    function leave(){if(!state.current.pinned)state.current.hover(null)}
    function click(e:MouseEvent){const p=hit(e);state.current.select(p?{...p}:null)}
    function key(e:KeyboardEvent){
      if(!positions.length||state.current.pinned)return;
      const s=state.current;
      if(e.key==='Enter' || e.key===' '){e.preventDefault();s.select({...positions[Math.max(0,s.focus)]});return}
      if(!e.key.startsWith('Arrow'))return;
      e.preventDefault();
      const choices=s.lit&&s.focus<0?[...s.lit]:positions.map(p=>p.i);
      if(!choices.length)return;
      const step=['ArrowLeft','ArrowUp'].includes(e.key)?-1:1;
      const i=s.focus<0?choices[0]:choices[(choices.indexOf(s.focus)+step+choices.length)%choices.length];
      s.hover({...positions[i]});
    }
    el.onpointermove=move;el.onpointerleave=leave;el.onclick=click;el.onkeydown=key;
    let timer=0;
    function resized(){clearTimeout(timer);timer=window.setTimeout(resize,150)}
    function resume(){baseReady=false;schedule()}
    document.addEventListener('visibilitychange',resume);
    still.addEventListener('change',resume);window.addEventListener('resize',resized);wake.current=schedule;resize();
    return ()=>{clearTimeout(timer);bg.remove();activity.remove();document.removeEventListener('visibilitychange',resume);for(const layer of layers)layer.node.remove();cancelAnimationFrame(frame);window.removeEventListener('resize',resized);still.removeEventListener('change',resume);
      el.onpointermove=el.onpointerleave=el.onclick=el.onkeydown=null};
  },[]);
  return <canvas ref={canvas} tabIndex={0} role="group" aria-roledescription="interactive star field" aria-label="Memory sky. Use arrow keys to explore stars and Enter to open a memory." />;
}
