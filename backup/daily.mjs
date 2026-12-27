import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,mkdirSync,existsSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync,gunzipSync} from 'node:zlib';

const endpoint=process.env.NEXUS_BACKUP_URL||'https://nexusbrain.apps.grok.bot/api/backup';
const groups=['notes','proposals','workspaces','conversations','messages','jobs'];
function check(ok){if(!ok)throw Error('Invalid archive')}
function validate(data){
  check(data.version===1 && typeof data.owner==='string' && data.owner && Date.parse(data.captured));
  for(const group of groups){
    const rows=data[group];
    check(Array.isArray(rows) && rows.every(row=>typeof row.id==='string' && row.id));
    check(new Set(rows.map(r=>r.id)).size===rows.length);
  }
  check(data.notes.length && data.notes.every(n=>typeof n.body==='string'));
  return data;
}
function seal(data,key){
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  const bytes=cipher.update(gzipSync(JSON.stringify(validate(data))));
  return Buffer.concat([Buffer.from('NXB1'),nonce,bytes,cipher.final(),cipher.getAuthTag()]);
}
export function open(bytes,key){
  check(bytes.length>32 && bytes.subarray(0,4).toString()==='NXB1');
  const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(4,16));
  decipher.setAuthTag(bytes.subarray(-16));
  const compressed=Buffer.concat([decipher.update(bytes.subarray(16,-16)),decipher.final()]);
  return validate(JSON.parse(gunzipSync(compressed,{maxOutputLength:128*1024*1024})));
}
export function day(now=new Date()){
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Chicago'}).format(now);
}
export async function save(folder,token,key,request=fetch,now=new Date()){
  check(/^nxb_[a-f0-9]{64}$/.test(token));
  mkdirSync(folder,{recursive:true});
  const file=join(folder,day(now)+'.nxb');
  if(existsSync(file)){
    open(readFileSync(file),key);
    return 'Already verified today';
  }
  const res=await request(endpoint,{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(60000)});
  check(res.ok);
  const snapshot=validate(await res.json());
  check(Math.abs(Date.parse(snapshot.captured)-Date.now())<600000);
  const tmp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  writeFileSync(tmp,seal(snapshot,key),{mode:0o600,flag:'wx',flush:true});
  try {
    const restored=open(readFileSync(tmp),key);
    check(JSON.stringify(restored)===JSON.stringify(snapshot));
    check(!existsSync(file));
    renameSync(tmp,file);
  } finally { if(existsSync(tmp))unlinkSync(tmp); }
  return 'Verified '+snapshot.notes.length+' notes';
}

// Offline recovery only. Never feed restored jobs into a live queue.
export function recover(file,key,destination){
  const data=open(readFileSync(file),key);
  writeFileSync(destination,JSON.stringify(data,null,2),{flag:'wx',mode:0o600,flush:true});
  return 'Recovered '+data.notes.length+' notes to a new local JSON file';
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  try {
    const input=JSON.parse(readFileSync(0,'utf8').trim());
    check(/^[a-f0-9]{64}$/.test(input.key));
    const key=Buffer.from(input.key,'hex');
    const [, ,mode,path]=process.argv;
    if(mode==='recover')console.log(recover(path,key,path+'.json'));
    else if(mode==='save')console.log(await save(path,input.token,key));
    else throw Error();
  } catch {console.error('Failed. Check credentials, network, disk and archive. Previous copies unchanged.');process.exitCode=1}
}
