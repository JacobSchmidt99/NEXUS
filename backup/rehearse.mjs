// Temporary local database only. No connection string, HTTP calls or dispatcher.
import {PGlite} from '@electric-sql/pglite';
import {readFileSync,readdirSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {deepStrictEqual} from 'node:assert/strict';

export async function rehearse(snapshot){
  const db=new PGlite();
  if(snapshot.version!==1 || !snapshot.notes?.length){await db.close();throw Error('Empty snapshot')}
  try {
    for(const name of readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort())
      await db.exec(readFileSync('migrations/'+name,'utf8'));
    await db.transaction(async tx=>{
      await tx.query("insert into users(id,email,password_hash) values ($1,'offline@example.invalid','disabled')",[snapshot.owner]);
      for(const [table,group,columns] of [
        ['workspaces','workspaces','id,name,created_at'],
        ['conversations','conversations','id,workspace_id,title,created_at,updated_at'],
        ['messages','messages','id,conversation_id,role,content,created_at'],
        ['memory_proposals','proposals','id,body,source,status,kind,project,tags,created_at'],
        ['memory_notes','notes','id,body,kind,project,tags,source,created_at,updated_at,trashed_at']
      ]){
        const records=snapshot[group];
        const args=[snapshot.owner, JSON.stringify(records)];
        // Load the original trash dates after inserts so expiration triggers cannot purge earlier rows.
        const select=table==='memory_notes'?columns.replace('trashed_at','null::timestamptz'):columns;
        await tx.query(`insert into ${table}(user_id,${columns})
          select $1,${select} from jsonb_populate_recordset(null::${table},$2::jsonb)`,args);
        if(table==='memory_notes') await tx.query(`update memory_notes m set trashed_at=r.trashed_at
          from jsonb_populate_recordset(null::memory_notes,$1::jsonb) r where r.id=m.id`,[args[1]]);
        const {rows}=await tx.query(`select row_to_json(r) as item from
          (select ${columns} from ${table} order by id) r`);
        const sorted=list=>list.sort((a,b)=>a.id.localeCompare(b.id));
        deepStrictEqual(sorted(rows.map(r=>r.item)),sorted([...records]));
      }
      // Archive job history as data only.
      await tx.exec('create table offline_history (item jsonb)');
      await tx.query('insert into offline_history select value from jsonb_array_elements($1)',[JSON.stringify(snapshot.jobs)]);
      deepStrictEqual((await tx.query('select * from dispatch_jobs')).rows,[]);
    });
    return snapshot.notes.length;
  } finally {await db.close()}
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  try {
    console.log('Verified notes in temporary database',await rehearse(JSON.parse(readFileSync(process.argv[2],'utf8'))));
  } catch {console.error('Offline rehearsal failed. Keep the original archive.');process.exitCode=1}
}
