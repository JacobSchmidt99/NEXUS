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
