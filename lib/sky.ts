import {sql} from './db';
import {completeHandoff, getMemory, saveMemory} from './memory';

export const agents=['claude','chatgpt','grok','codex'];
export async function skyPage(user:string, offset=0, version=''){
  const [stats]=await sql<{rev:string}>(`select count(*)::text||':'||coalesce(max(updated_at)::text,'')||':'||coalesce((select max(updated_at)::text from grok_handoff_dispatches where user_id=$1),'') as rev
    from memory_notes where user_id=$1`,[user]);
  const notes=version===stats.rev && !offset ? null : await sql(`
    select m.id,left(body,1200) as preview,lower(m.project) as project,m.tags,m.source,
      m.created_at::text as created, d.status as delivery,
      array(select distinct ref[1] from regexp_matches(body,'(?:^|[^A-Za-z0-9_])id:([A-Za-z0-9_-]{8,80})','g') ref limit 100) as links
    from memory_notes m left join grok_handoff_dispatches d on d.memory_id=m.id
    where m.user_id=$1 order by m.created_at desc,m.id desc limit 501 offset $2`,[user,offset]);
  const page={owner:user,version:stats.rev,notes:notes?.slice(0,500)??null,more:notes?.length===501};
  if(offset) return page;
  await sql("delete from sky_trash where removed<=now()-interval '30 days' and user_id=$1",[user]);
  const trash=await sql("select id,left(note->>'body',85) as title,(removed+interval '30 days')::text as expires from sky_trash where user_id=$1 order by removed desc",[user]);
  const paused=await sql<{agent:string}>("select agent from sky_pauses where user_id=$1",[user]);
  const jobs=await sql(`select id,agent,proposer as source,left(prompt,240) as preview,case when answered_at is not null then 'answered' else state end as state,created::text as created,
    substring(prompt from 'id:([A-Za-z0-9_-]{8,80})') as target from dispatch_jobs where owner_id=$1
    order by (state in ('running','stopping','uncertain','expired','manual','draft','queued')) desc,created desc limit 200`,[user]);
  const [control]=await sql("select paused,seen>now()-interval '180 seconds' as online from dispatch_control where owner_id=$1",[user]);
  return {...page,trash,jobs,paused:paused.map(p=>p.agent),online:!!control?.online,
    live:process.env.DISPATCH_OWNER_ID===user && process.env.DISPATCH_LIVE==='yes' && !control?.paused};
}

export async function skyAction(user:string,b:Record<string,unknown>){
  const agent=String(b.agent||''), id=String(b.id||'');
  if(b.action==='pause' && agents.includes(agent) && typeof b.paused==='boolean'){
    await sql(b.paused?'insert into sky_pauses values($1,$2) on conflict do nothing':
      'delete from sky_pauses where user_id=$1 and agent=$2',[user,agent]);
    return true;
  }
  if(!id) return false;
  if(b.action==='restore'){
    const rows=await sql(`with old as (delete from sky_trash where user_id=$1 and id=$2
      and removed>now()-interval '30 days' returning note),
      restored as (insert into memory_notes (id,user_id,body,kind,project,tags,source,created_at,updated_at)
      select $2,$1,note->>'body',note->>'kind',note->>'project',note->>'tags',note->>'source',
        (note->>'created_at')::timestamptz,now() from old returning id)
      insert into sky_audit select $1,id,'restore',now() from restored returning memory_id`,[user,id]);
    return !!rows.length;
  }
  if(b.action==='answered'){
    if(b.job) return !!(await sql("update dispatch_jobs set answered_at=now() where owner_id=$1 and id=$2 and state='manual' returning id",[user,id])).length;
    return !('error' in await completeHandoff(user,id));
  }
  if(b.action==='send' && agents.includes(agent) && agent!=='codex'){
    const note=await getMemory(user,id);
    if(!note || note.source.toLowerCase().replace(/-bot$/,'')===agent) return false;
    // A tagged reference is discoverable over MCP. Only the existing save path can notify Grok.
    const result=await saveMemory(user,{project:note.project.toLowerCase(),source:'manual',
      tags:'handoff,for-'+agent,content:'Please review NEXUS memory id:'+id+' and save your reply with handoff-result.'});
    return 'error' in result?false:result;
  }
  return false;
}
