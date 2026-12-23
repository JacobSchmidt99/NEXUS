import {readAccount} from '../../../lib/auth';
import {beginLimit,readLimitedJson} from '../../../lib/limit';
import {publicOrigin} from '../../../lib/origin';
import {skyPage,skyAction} from '../../../lib/sky';
import {deleteNote,promotePending} from '../../../lib/memory';

export const runtime='nodejs';
async function serve(req:Request){
  const slot=await beginLimit(req,'brain');
  const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
  if(!slot.ok) return reply({error:'Try again shortly.'},429);
  try{
    const user=await readAccount(req);
    if(!user) return reply({error:'Sign in again.'},401);
    if(req.method==='GET'){
      const q=new URL(req.url).searchParams;
      const created=q.get('before'),id=q.get('id');
      if((created!==null||id!==null) && (!created||!id||id.length>100||created.length>64||!Number.isFinite(Date.parse(created)))) return reply({},400);
      if(!id && !q.has('version')) await promotePending(user.id);
      return reply(await skyPage(user.id,created&&id?{created,id}:null,q.get('version')||''));
    }
    if(req.headers.get('origin')!==publicOrigin(req) || !req.headers.get('content-type')?.startsWith('application/json')) return reply({},403);
    const b=await readLimitedJson(req,2048) as Record<string,unknown>;
    if(b===null) return reply({error:'Request is too large.'},413);
    if(!b || b.owner!==user.id) return reply({error:'Account changed. Refresh the page.'},403);
    const result=b.action==='trash'?await deleteNote(user.id,String(b.id||'')):await skyAction(user.id,b);
    return result?reply(result):reply({error:'Unable to apply this change. Refresh and try again.'},409);
  }catch{return reply({error:'Could not confirm the change. Check the latest status.'},500);}
  finally{slot.done();}
}
export {serve as GET,serve as POST};
