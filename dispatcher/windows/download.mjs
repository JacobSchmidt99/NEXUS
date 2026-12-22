import { createHash, verify } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Public npm registry signing key distributed with Corepack.
const key = { format:'der', type:'spki', key:Buffer.from(
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==','base64') };
const registry = 'https://registry.npmjs.org/@openai/codex/';
export function packageVersion(arch) {
  if (!['x64','arm64'].includes(arch)) throw Error('Unsupported architecture');
  return '0.179.0-win32-' + arch;
}
export function checkSignature(meta, version, publicKey = key) {
  const { integrity, signatures } = meta.dist;
  if (meta.name !== '@openai/codex' || meta.version !== version ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ||
      !signatures?.some(s => verify('sha256', Buffer.from('@openai/codex@'+version+':'+integrity),
        publicKey, Buffer.from(s.sig, 'base64')))) throw Error('Untrusted Codex release. Stopped.');
  return integrity;
}
export function checkBytes(bytes, integrity) {
  if ('sha512-'+createHash('sha512').update(bytes).digest('base64') !== integrity)
    throw Error('Codex checksum mismatch. Stopped.');
}
async function read(url, max) {
  const r = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(180000)});
  if (!r.ok) throw Error('npm registry unavailable. No installation.');
  let length=0;
  const parts=[];
  for await (const chunk of r.body) {
    length+=chunk.length;
    if (length>max) throw Error('Oversized download');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
export function nativeBin(dir) {
  const files = fs.readdirSync(dir,{recursive:true}).filter(f=>/(^|[\\/])codex\.exe$/i.test(f));
  if (files.length !== 1) throw Error('Expected one native Codex executable');
  return join(dir,files[0]);
}
export function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
export async function installCli(root,tar) {
  const version=packageVersion(process.arch);
  const meta=JSON.parse(await read(registry+version,1024*1024));
  const integrity=checkSignature(meta,version);
  const bytes=await read(registry+'-/codex-'+version+'.tgz',256*1024*1024);
  checkBytes(bytes,integrity);
  const temp=fs.mkdtempSync(join(root,'stage-'));
  try {
    const archive=join(temp,'codex.tgz'), out=join(temp,'cli');
    fs.writeFileSync(archive,bytes,{flag:'wx'});
    fs.mkdirSync(out);
    if (spawnSync(tar,['-xf',archive,'-C',out],{timeout:120000}).status!==0)
      throw Error('Windows tar extraction failed');
    const file=nativeBin(out);
    fs.writeFileSync(join(out,'.verified'),digest(file),{flag:'wx'});
    fs.renameSync(out,join(root,'cli'));
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}
