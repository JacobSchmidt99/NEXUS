import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {checkBytes, checkSignature, packageVersion} from './download.mjs';
import {validRole} from './setup.mjs';
import {worker} from '../runner.mjs';
const version=packageVersion('x64');
const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'P-256'});
const bytes=Buffer.from('test tarball');
const integrity='sha512-'+createHash('sha512').update(bytes).digest('base64');
const sig=sign('sha256',Buffer.from('@openai/codex@'+version+':'+integrity),privateKey).toString('base64');
const meta={name:'@openai/codex',version,dist:{integrity,signatures:[{sig}]}};
test('matching signature and archive pass together',()=>checkBytes(bytes, checkSignature(meta,version,publicKey)));
test('reject changed archive',()=>assert.throws(()=>checkBytes(Buffer.from('changed'),integrity)));
test('reject unrelated signing key',()=>assert.throws(()=>checkSignature(meta,version)));
test('reject version substitution',()=>assert.throws(()=>checkSignature(meta,packageVersion('arm64'),publicKey)));
test('reject unsupported targets',()=>assert.throws(()=>packageVersion('ia32')));
test('accept only worker permissions',()=>{
  const role=(...names)=>validRole({result:{tools:names.map(name=>({name}))}});
  assert.ok(role('submit_result','claim_task'));
  assert.ok(!role('claim_task','submit_result','dispatch_task'));
  assert.ok(!role('claim_task'));
});
test('reject other servers before polling',async()=>{
  await assert.rejects(worker({RUN_CODEX:'yes',DISPATCH_CODEX:'fake',DISPATCH_URL:'https://example.invalid/mcp'}),/configuration/);
});
test('offline preflight exits without prompting or exposing keys',()=>{
  const r=spawnSync(process.execPath,['setup.mjs','--check'],{cwd:import.meta.dirname,env:{...process.env,OPENAI_API_KEY:'not-a-secret'},encoding:'utf8',timeout:10000});
  assert.equal(r.status,0);
  assert.match(r.stdout,/CHECK No API key conflict/);
  assert.match(r.stdout,/PASS Runner syntax/);
  assert.doesNotMatch(r.stdout,/not-a-secret|Choose one/);
});

import {mediumSession, checkWorkspace} from './setup.mjs';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('ordinary user session accepts filtered administrator membership',()=>{
  assert.ok(mediumSession({status:0,stdout:'"S-1-5-32-544"\r\n"Mandatory Label","S-1-16-8192"'}));
  assert.ok(mediumSession({status:0,stdout:'S-1-16-8192'}));
});
test('elevated, system, missing or failed token checks stop setup',()=>{
  for(const stdout of ['S-1-16-12288','S-1-16-16384','','S-1-16-8192 S-1-16-12288'])
    assert.equal(mediumSession({status:0,stdout}),false);
  assert.equal(mediumSession({status:1,stdout:'S-1-16-8192'}),false);
});
test('review folder must be the fixed standalone checkout',t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'nexus-check-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.throws(()=>checkWorkspace(dir,dir));
  fs.mkdirSync(join(dir,'.git'));
  assert.throws(()=>checkWorkspace(dir,dir+'-other'));
  fs.writeFileSync(join(dir,'.env.example'),'');
  checkWorkspace(dir,dir);
  fs.mkdirSync(join(dir,'nested'));
  for(const name of ['.env.local','private.pem','.npmrc','.mcp.json']){
    const file=join(dir,'nested',name);
    fs.writeFileSync(file,'');
    assert.throws(()=>checkWorkspace(dir,dir));
    fs.unlinkSync(file);
  }
});
