import {sql} from './db';
import {completeHandoff, getMemory, saveMemory} from './memory';
import {listHandoffs} from './handoffs';

export const agents=['claude','chatgpt','grok','codex'];
export type Cursor = { created: string; id: string };
export async function skyPage(user: string, cursor: Cursor | null = null, version = '') {
  // Compare IDs and modification times as well as counts: simultaneous
  // restore/delete can leave both the count and the newest timestamp intact.
  const [stats] = await sql<{rev:string; total:number}>(`
    select count(*)::int as total,
      md5(coalesce(string_agg(id || ':' || updated_at::text, ',' order by id),'')
        || coalesce((select max(updated_at)::text from grok_handoff_dispatches where user_id=$1),'')
        || coalesce((select max(updated_at)::text from handoffs where user_id=$1),'')) as rev
      from active_memories where user_id=$1`,[user]);
  const notes = version === stats.rev && !cursor ? null : await sql<{
    id:string; created:string;preview:string;links:string[];delivery:string|null
  }>(`select m.id,left(body,1200) as preview,lower(m.project) as project,m.tags,m.source,
      m.created_at::text as created,d.status as delivery,
      array(select distinct ref[1] from regexp_matches(body,'(?:^|[^A-Za-z0-9_])id:([A-Za-z0-9_-]{8,80})','g') ref limit 100) as links
    from active_memories m left join grok_handoff_dispatches d on d.memory_id=m.id
    where m.user_id=$1 and ($2::timestamptz is null or (m.created_at,m.id)<($2::timestamptz,$3))
    order by m.created_at desc,m.id desc limit 501`,[user,cursor?.created??null,cursor?.id??null]);
  const page={owner:user,version:stats.rev,total:stats.total,notes:notes?.slice(0,500)??null,more:notes?.length===501};
  if(cursor) return page;

  // One round trip for controls, recent tasks and Trash. Expired rows are
  // invisible immediately even though the CTE shares our statement snapshot.
  const [meta]=await sql<{trash:unknown[];paused:string[];jobs:unknown[];online:boolean;blocked:boolean}>(`
    with purge as (delete from memory_notes where user_id=$1 and trashed_at<=now()-interval '30 days')
    select
      coalesce((select json_agg(t) from (
        select id,left(body,85) as title,(trashed_at+interval '30 days')::text as expires
        from memory_notes where user_id=$1 and trashed_at>now()-interval '30 days' order by trashed_at desc
      ) t),'[]') as trash,
      array(select agent from sky_pauses where user_id=$1) as paused,
      coalesce((select json_agg(j) from (
        select id,agent,proposer as source,left(prompt,240) as preview,
          case when answered_at is not null then 'answered' else state end as state,created::text as created,
          substring(prompt from 'id:([A-Za-z0-9_-]{8,80})') as target
        from dispatch_jobs where owner_id=$1
        order by (answered_at is null and state in ('running','stopping','uncertain','expired','manual','draft','queued')) desc,
          created desc limit 200
      ) j),'[]') as jobs,
      coalesce(c.paused,false) as blocked,coalesce(c.seen>now()-interval '180 seconds',false) as online
    from (select 1) seed left join dispatch_control c on c.owner_id=$1`,[user]);
  return {...page,...meta,handoffs:await listHandoffs(user),live:process.env.DISPATCH_OWNER_ID===user && process.env.DISPATCH_LIVE==='yes' && !meta.blocked};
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
    const rows=await sql(`with restored as (
      update memory_notes set trashed_at=null where user_id=$1 and id=$2
        and trashed_at>now()-interval '30 days' returning id)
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
