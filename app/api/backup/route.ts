import { createHash, timingSafeEqual } from "node:crypto";
import { sql } from "../../../lib/db";

export const runtime = "nodejs";

// The server selects the owner. No cookies, dispatcher keys or MCP tokens.
export async function POST(req: Request) {
  const owner = process.env.DISPATCH_OWNER_ID?.trim();
  const digest = process.env.NEXUS_BACKUP_SHA256 ?? "";
  const token = /^Bearer (nxb_[a-f0-9]{64})$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!owner || !/^[a-f0-9]{64}$/.test(digest) || !token || req.headers.has("origin") ||
      !timingSafeEqual(createHash("sha256").update(token).digest(), Buffer.from(digest,"hex")))
    return new Response(null,{status:401});

  // One statement gives all collections the same database snapshot.
  try {
    const [snapshot] = await sql(`select 1 as version, now() as captured, u.id as owner,
      array(select row_to_json(r) from (select id,body,kind,project,tags,source,created_at,updated_at,trashed_at
        from memory_notes where user_id=u.id order by id) r) as notes,
      array(select row_to_json(r) from (select id,body,source,status,kind,project,tags,created_at
        from memory_proposals where user_id=u.id order by id) r) as proposals,
      array(select row_to_json(r) from (select id,name,created_at from workspaces where user_id=u.id) r) as workspaces,
      array(select row_to_json(r) from (select id,workspace_id,title,created_at,updated_at
        from conversations where user_id=u.id) r) as conversations,
      array(select row_to_json(r) from (select id,conversation_id,role,content,created_at
        from messages where user_id=u.id) r) as messages,
      array(select row_to_json(r) from (select id,project,agent,proposer,prompt,result,state,created,answered_at
        from dispatch_jobs where owner_id=u.id) r) as jobs
      from users u where u.id=$1`,[owner]);
    if (!snapshot) return new Response(null,{status:503});
    return Response.json(snapshot,{headers:{"Cache-Control":"private, no-store"}});
  } catch {
    return new Response(null,{status:503});
  }
}
