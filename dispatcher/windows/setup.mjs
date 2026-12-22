import * as fs from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { Writable } from 'node:stream';
import { digest, nativeBin, installCli, packageVersion } from './download.mjs';

const env=process.env, here=import.meta.dirname;
const root=join(env.LOCALAPPDATA || '.', 'NexusReviewPilot05');
const workspace=join(env.LOCALAPPDATA || '.', 'NexusReviewWorkspace05');
const system=env.SystemRoot || 'C:\\Windows';
const tar=join(system,'System32','tar.exe');
const compiler=join(system,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
const settings=join(root,'worker.dat'), adapter=join(root,'Account.exe');
const marker=join(root,'.nexus-05'), cli=join(root,'cli');
const files=['setup.mjs','download.mjs','Setup.cmd','Account.cs','README.txt','runner.mjs'];
function source(name){
  const file=join(here,name);
  return name==='runner.mjs' && !fs.existsSync(file) ? join(here,'..',name) : file;
}
function requireOK(ok,msg){ if(!ok) throw Error(msg); }
function run(bin,args,options={}) {
  return spawnSync(bin,args,{encoding:'utf8',timeout:20000,...options});
}
export function mediumSession(result){
  if(result.status!==0 || !result.stdout) return false;
  const levels=result.stdout.match(/\bS-1-16-\d+\b/g) || [];
  return levels.length===1 && levels[0]==='S-1-16-8192';
}
function ordinarySession(){
  return process.platform==='win32' && mediumSession(
    run(join(system,'System32','whoami.exe'),['/groups','/fo','csv','/nh']));
}
export function readiness(){
  const checks=[
    ['Windows',process.platform==='win32'],
    ['Current user session (non-elevated)',ordinarySession()],
    ['Node '+process.version,parseInt(process.versions.node)>=24],
    ['CPU '+process.arch,['arm64','x64'].includes(process.arch)],
    ['Git',run('git.exe',['--version']).status===0],
    ['Windows tar',fs.existsSync(tar)],
    ['Windows .NET compiler',fs.existsSync(compiler)],
    ['No API key conflict',!env.OPENAI_API_KEY && !env.CODEX_API_KEY],
    ['No prior pilot to retire',!!env.LOCALAPPDATA && !fs.existsSync(join(env.LOCALAPPDATA,'NexusReviewPilot','.nexus-pilot-v1')) && !fs.existsSync(join(env.LOCALAPPDATA,'NexusReviewPilot04','.nexus-04'))],
    ['Package files',files.every(f=>fs.existsSync(source(f)))],
    ['Runner syntax',run(process.execPath,['--check',source('runner.mjs')]).status===0],
  ];
  for (const [name,ok] of checks) console.log(ok?'PASS':'CHECK', name);
  return checks.every(c=>c[1]);
}
async function ask(label,secret=false){
  const sink=new Writable({write(chunk,enc,done){done();}});
  if(secret) process.stdout.write(label);
  const rl=createInterface({input:process.stdin,output:secret?sink:process.stdout,terminal:true,historySize:0});
  try { return (await rl.question(secret?'':label)).trim(); }
  finally { rl.close(); if(secret) console.log(); }
}
function account(action,input='',bin=adapter){
  const a=run(bin,[action],{input});
  requireOK(a.status!==2,'Open normally under your current account. Do not run as administrator.');
  requireOK(a.status===0 && a.stdout,'Windows account or credential check failed.');
  return a.stdout;
}
async function confirm(bin=adapter){
  account('account','',bin);
  console.log('Using your current Windows account. The runner shares your user permissions.');
  requireOK((await ask('Continue with this action? [y/N] ')).toLowerCase()==='y','Cancelled.');
}
async function install(){
  requireOK(!fs.existsSync(root),'Pilot folder already exists. Remove the existing pilot first.');
  console.log('Install local files under '+root+' and test Windows protection with dummy data.');
  requireOK((await ask('Install for your current Windows account? [y/N] ')).toLowerCase()==='y','Cancelled.');
  const tmp=fs.mkdtempSync(join(env.LOCALAPPDATA,'NexusStage-'));
  try {
    for(const f of files) fs.copyFileSync(source(f),join(tmp,f));
    const exe=join(tmp,'Account.exe');
    const r=run(compiler,['/nologo','/noconfig','/reference:System.dll','/reference:System.Security.dll','/out:'+exe,join(tmp,'Account.cs')],{cwd:tmp});
    requireOK(r.status===0,'Unable to build Windows account helper.');
    account('account','',exe);
    requireOK(account('open',account('protect','test',exe),exe)==='test','Windows protection test failed.');
    fs.writeFileSync(join(tmp,'.nexus-05'),'NEXUS-05');
    fs.renameSync(tmp,root);
    console.log('PASS Windows protection test. Installed local files only. No worker started.');
  } finally { if(fs.existsSync(tmp)) fs.rmSync(tmp,{recursive:true,force:true}); }
}
export function validRole(body){
  return !body?.error && Array.isArray(body?.result?.tools) &&
    body.result.tools.map(t=>t.name).sort().join(',')==='claim_task,submit_result';
}
async function verifyWorker(endpoint,token){
  requireOK(/^[!-~]{32,512}$/.test(token),'Invalid worker token format.');
  const r=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  requireOK(r.ok && validRole(await r.json()),'Worker access not confirmed. Check deployment and token role.');
}
export function checkWorkspace(dir,expected=workspace){
  requireOK(dir===expected && isAbsolute(dir) && fs.existsSync(dir) &&
    fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink(),
    'Use a separate local clone at '+expected);
  const git=join(dir,'.git');
  requireOK(fs.existsSync(git) && fs.lstatSync(git).isDirectory() &&
    !fs.lstatSync(git).isSymbolicLink(),'A standalone Git clone is required.');
  const stack=[dir];
  while(stack.length){
    const parent=stack.pop();
    for(const item of fs.readdirSync(parent,{withFileTypes:true})){
      if(parent===dir && item.name==='.git') continue;
      requireOK(!item.isSymbolicLink() && !/^(\.git|\.mcp\.json|\.npmrc|\.netrc|\.env(?!\.example$)(?:\..*)?|.*\.(pem|pfx|key))$/i.test(item.name),
        'Remove links, nested repositories or private settings from the review clone.');
      if(item.isDirectory()) stack.push(join(parent,item.name));
    }
  }
}
function checkout(dir){
  checkWorkspace(dir);
  const status=run('git.exe',['--no-optional-locks','-c','core.fsmonitor=false','-C',dir,'status','--porcelain','--ignored']);
  requireOK(status.status===0 && !status.stdout.trim(),'Use a clean clone without ignored or untracked files.');
}
function verifiedBin(){
  const bin=nativeBin(cli);
  requireOK(digest(bin)===fs.readFileSync(join(cli,'.verified'),'utf8'),'Codex changed. Stop and reinstall.');
  return bin;
}
async function lock(){
  const server=createServer(socket=>socket.destroy());
  await new Promise((yes,no)=>server.once('error',no).listen('\\\\.\\pipe\\NexusReviewPilot05',yes));
  return server;
}
async function main(action){
  if(action!=='start'){
    console.log('NEXUS 0.5 | Offline readiness check');
    const ok=readiness();
    console.log('Check complete. Nothing installed or started.');
    if(action==='--check' || !process.stdin.isTTY || process.platform!=='win32') return;
    console.log('Enter = exit   2 Install files   3 Download verified Codex   4 Sign in');
    console.log('5 Configure   6 Run now   7 Start at sign-in   8 Disable startup   9 Remove');
    action=await ask('Choose one option: ');
    if(!/^[2-9]$/.test(action)) return;
    requireOK(ok || ['8','9'].includes(action),'Resolve CHECK items first.');
  }
  requireOK(process.platform==='win32' && isAbsolute(env.LOCALAPPDATA),'Windows is required.');
  requireOK(ordinarySession(),'Open normally from File Explorer. Do not run as administrator.');
  if(action==='2') return install();
  requireOK(fs.existsSync(marker) && !fs.lstatSync(root).isSymbolicLink() &&
    fs.readFileSync(marker,'utf8')==='NEXUS-05','Install option 2 first.');
  const startup=join(account('startup'),'NexusReviewPilot05.cmd');
  if(action==='8'){
    fs.rmSync(startup,{force:true});
    console.log('Startup disabled. Stop the running console with Ctrl+C after pending work finishes.');
    return;
  }
  const guard=await lock();
  try {
    if(action==='9'){
      if(await ask('Type REMOVE to delete the pilot, login and settings: ')==='REMOVE'){
        fs.rmSync(startup,{force:true});
        fs.rmSync(root,{recursive:true});
        console.log('Removed. Revoke the worker token separately.');
      }
      return;
    }
    requireOK(!env.OPENAI_API_KEY && !env.CODEX_API_KEY,'API key conflict.');
    if(action!=='start') await confirm();
    if(action==='3'){
      requireOK(!fs.existsSync(cli),'Private CLI already installed.');
      console.log('Verifying @openai/codex '+packageVersion(process.arch));
      await installCli(root,tar);
      verifiedBin();
      console.log('Verified private Codex installed.');
      return;
    }
    const bin=verifiedBin();
    const home=join(root,'codex-home');
    const safe={};
    for(const k of ['USERPROFILE','PATH','APPDATA','LOCALAPPDATA','SYSTEMROOT','TEMP','TMP','PATHEXT'])
      if(env[k]) safe[k]=env[k];
    safe.CODEX_HOME=home;
    if(action==='4'){
      fs.mkdirSync(home,{recursive:true});
      console.log('Select ChatGPT sign-in only.');
      requireOK(run(bin,['login'],{cwd:root,env:safe,timeout:300000,stdio:'inherit'}).status===0,'Login failed.');
      return;
    }
    const login=run(bin,['login','status'],{cwd:root,env:safe});
    requireOK(login.status===0 && /logged in (using|with) chatgpt/i.test(login.stdout+login.stderr),'Sign in with ChatGPT first.');
    const {worker,endpoint}=await import(pathToFileURL(join(root,'runner.mjs')));
    if(action==='5'){
      const dir=workspace;
      checkout(dir);
      const token=await ask('DISPATCH_CODEX worker token only (hidden): ',true);
      await verifyWorker(endpoint,token);
      fs.writeFileSync(settings,account('protect',JSON.stringify({dir,token,endpoint})));
      console.log('Saved for this account. No task claimed.');
      return;
    }
    let saved;
    try { saved=JSON.parse(account('open',fs.readFileSync(settings,'utf8'))); }
    catch { throw Error('Cannot read protected settings. Reconfigure this account.'); }
    requireOK(saved.endpoint===endpoint,'Reconfigure this account.');
    checkout(saved.dir);
    await verifyWorker(endpoint,saved.token);
    if(action==='7'){
      requireOK(!/[%!\r\n"]/.test(process.execPath+root),'Unsupported startup path.');
      fs.writeFileSync(startup,'@echo off\r\nset "NODE_OPTIONS="\r\nset "NODE_PATH="\r\n"'+process.execPath+'" "'+join(root,'setup.mjs')+'" start\r\n',{flag:'wx'});
      console.log('Starts at the next sign-in. No job started now.');
      return;
    }
    console.log('Polling every 60 seconds. Ctrl+C stops polling. Check pending reviews separately.');
    await worker({...safe,CODEX_BIN:bin,DISPATCH_URL:endpoint,DISPATCH_CODEX:saved.token,REVIEW_DIR:saved.dir,RUN_CODEX:'yes'},()=>{ checkout(saved.dir); verifiedBin(); });
  } finally {guard.close();}
}
if(process.argv[1] && resolve(process.argv[1])===import.meta.filename)
  main(process.argv[2]).catch(e=>{
    console.error(e.code==='EADDRINUSE'?'Pilot already active.':e.code?'Setup stopped ('+e.code+').':e.message);
    process.exitCode=1;
  });
