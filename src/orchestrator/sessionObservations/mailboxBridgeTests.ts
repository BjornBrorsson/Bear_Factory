import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {ObservationMailboxAdapter,ObservationMailboxConfig,publishObservationMailboxOnce} from './mailboxBridge';
import {readSessionObservations,SESSION_FRESHNESS_MS} from '../dashboard/sessionObservations';

const NOW=Date.parse('2026-01-02T10:00:00.000Z');
const iso=(n:number)=>new Date(n).toISOString();
const alias='00000000-0000-4000-8000-000000000001';
const row=(last=NOW-1000)=>({alias,revision:'a'.repeat(64),source:'dot',state:'running',lastSeenAt:iso(last),capabilities:{view:true,message:true,pause:false,resume:null},project:'Synthetic project',ticket:'DEMO-1'});
const snap=(capture=NOW,rows:unknown[]=[row(capture-1000)])=>({schemaVersion:1,capturedAt:iso(capture),observations:rows});
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)+'\n');
const digest=(buf:Buffer,length:number)=>createHash(length===64?'sha256':'sha1').update('blob '+buf.length+'\0').update(buf).digest('hex');
const repository='fixture-owner/fixture-mailbox',repositoryId=123456,defaultBranch='main',mailboxPath='observations/sessions.json';
const authorityRef='f'.repeat(64);
const fakeRepo={id:repositoryId,full_name:repository,private:true,visibility:'private',default_branch:defaultBranch,archived:false,disabled:false};
function config(root:string):ObservationMailboxConfig{
 return {repository,repositoryId,defaultBranch,mailboxPath,outputFile:path.join(root,'publisher','snapshot.json'),
 publisherUid:process.getuid!(),readerGid:fs.statSync(path.join(root,'publisher')).gid,excludedRoots:[path.join(root,'unrelated')],
 publisherProvenanceMethod:'protected-publisher-branch',publisherAuthorityRef:authorityRef};
}
function provision():string{
 const root=fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()),'mailbox-observation-fixture-'));
 fs.chmodSync(root,0o750);fs.mkdirSync(path.join(root,'publisher'),{mode:0o750});fs.chmodSync(path.join(root,'publisher'),0o750);fs.mkdirSync(path.join(root,'unrelated'),{mode:0o700});
 return root;
}
interface Overrides {repo?:unknown;secondRepo?:unknown;branch?:unknown;secondBranch?:unknown;file?:unknown;blob?:Record<string,unknown>;binding?:Record<string,unknown>;tree?:Record<string,unknown>;treeEntries?:unknown[];proof?:Record<string,unknown>;delayMs?:number;length?:40|64;}
function synthetic(bytes:Buffer,overrides:Overrides={}):{api:ObservationMailboxAdapter;calls:string[]}{
 const calls:string[]=[];let repos=0,branches=0;
 const length=overrides.length??64,head='b'.repeat(length);
 const branch={name:defaultBranch,commit:{sha:head,commit:{tree:{sha:'c'.repeat(length)}}}};
 const api:ObservationMailboxAdapter={
  repository:async(name,signal)=>{
   assert.equal(name,repository);assert.equal(signal.aborted,false);calls.push('repo');repos++;
   return repos===2&&overrides.secondRepo!==undefined?overrides.secondRepo:overrides.repo??fakeRepo;
  },
  branch:async(name,ref,signal)=>{
   assert.equal(name,repository);assert.equal(ref,defaultBranch);assert.equal(signal.aborted,false);calls.push('branch');branches++;
   return branches===2&&overrides.secondBranch!==undefined?overrides.secondBranch:overrides.branch??branch;
  },
  treeEntry:async(name,id,filePath,ref,signal)=>{
   assert.equal(name,repository);assert.equal(id,repositoryId);assert.equal(filePath,mailboxPath);assert.equal(ref,head);assert.equal(signal.aborted,false);calls.push('tree');
   return {repositoryId,repository,ref:head,path:mailboxPath,rootTreeSha:'c'.repeat(length),
    entries:overrides.treeEntries??[{path:'observations',mode:'040000',type:'tree',sha:'d'.repeat(length)},
      {path:mailboxPath,mode:'100644',type:'blob',sha:digest(bytes,length)}],...overrides.tree};
  },
  publisherProvenance:async(request,signal)=>{
   assert.equal(signal.aborted,false);assert.equal(request.repositoryId,repositoryId);assert.equal(request.repository,repository);assert.equal(request.branch,defaultBranch);
   assert.equal(request.ref,head);assert.equal(request.path,mailboxPath);assert.equal(request.blobSha,digest(bytes,length));
   assert.equal(request.contentSha256,createHash('sha256').update(bytes).digest('hex'));
   assert.equal(request.authorityRef,authorityRef);assert.ok(Object.isFrozen(request));calls.push('provenance');
   return {...request,verified:true,...overrides.proof};
  },
  file:async(name,id,filePath,ref,signal)=>{
   assert.equal(name,repository);assert.equal(id,repositoryId);assert.equal(filePath,mailboxPath);assert.equal(ref,head);assert.equal(signal.aborted,false);calls.push('file');
   if(overrides.delayMs)await new Promise(r=>setTimeout(r,overrides.delayMs));
   return overrides.file??{repositoryId,repository,ref:head,contents:{type:'file',path:mailboxPath,name:'sessions.json',size:bytes.length,
    encoding:'base64',sha:digest(bytes,length),content:bytes.toString('base64').match(/.{1,60}/g)?.join('\n')??'',...overrides.blob},...overrides.binding};
  }
 };
 return {api,calls};
}
const tests:{name:string;run:()=>void|Promise<void>}[]=[];
const test=(name:string,run:()=>void|Promise<void>)=>tests.push({name,run});
async function withRoot(run:(root:string,c:ObservationMailboxConfig)=>void|Promise<void>){
 const root=provision();try{await run(root,config(root));}finally{fs.rmSync(root,{recursive:true,force:true});}
}
const publish=(c:ObservationMailboxConfig,bytes:Buffer,n=NOW,opts:Overrides={})=>publishObservationMailboxOnce(c,synthetic(bytes,opts).api,()=>n);
function preserved(c:ObservationMailboxConfig,bytes:Buffer,stat?:fs.Stats){
 assert.deepEqual(fs.readFileSync(c.outputFile),bytes);
 if(stat){const cur=fs.statSync(c.outputFile);assert.equal(cur.ino,stat.ino);assert.equal(cur.mtimeMs,stat.mtimeMs);}
}
test('exact authenticated private repo and pinned 40/64-hex blob reads, protected publication',async()=>{
 for(const length of [40,64] as const)await withRoot(async(_root,c)=>{
  const raw=encode(snap()),{api,calls}=synthetic(raw,{length});
  assert.deepEqual(await publishObservationMailboxOnce(c,api,()=>NOW),{state:'published',capturedAt:iso(NOW),stale:false,rowCount:1});
  assert.deepEqual(calls,['repo','branch','tree','file','provenance','repo','branch']);
  preserved(c,raw);const stat=fs.statSync(c.outputFile);
  assert.equal(stat.uid,process.getuid!());assert.equal(stat.gid,c.readerGid);assert.equal(fs.statSync(path.dirname(c.outputFile)).mode&0o7777,0o750);
  assert.equal(stat.mode&0o777,0o640);assert.equal(stat.nlink,1);
  const local=readSessionObservations(c.outputFile,c.publisherUid,NOW);
  assert.equal(local.available,true);assert.equal(local.rows[0].state,'running');assert.equal(local.rows[0].lastSeenAt,iso(NOW-1000));
  const later=NOW+SESSION_FRESHNESS_MS+1000;
  assert.deepEqual(await publish(c,raw,later),{state:'unchanged',capturedAt:iso(NOW),stale:true,rowCount:1});
  preserved(c,raw,stat);assert.equal(readSessionObservations(c.outputFile,c.publisherUid,later).rows[0].state,'unknown');
  assert.equal(readSessionObservations(c.outputFile,c.publisherUid,later).rows[0].capabilities.message,null);
  assert.deepEqual(await publish(c,encode(snap(NOW+1_000)),NOW+1_000),{state:'published',capturedAt:iso(NOW+1_000),stale:false,rowCount:1});
  assert.notEqual(fs.statSync(c.outputFile).ino,stat.ino,'atomic replacement uses a new inode');
  assert.deepEqual(fs.readdirSync(path.dirname(c.outputFile)),['snapshot.json']);
 });
});
test('stale mailbox is historical on first read and empty snapshot does not invent an idle session',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-SESSION_FRESHNESS_MS-1000));
 assert.equal((await publish(c,old)).state,'published');preserved(c,old);
 const observed=readSessionObservations(c.outputFile,c.publisherUid,NOW);
 assert.equal(observed.stale,true);assert.equal(observed.rows[0].state,'unknown');assert.equal(observed.rows[0].lastReportedState,'running');
 const empty=encode(snap(NOW,[]));assert.equal((await publish(c,empty)).state,'published');
 assert.deepEqual(readSessionObservations(c.outputFile,c.publisherUid,NOW).rows,[]);
}));
test('reject wrong repo/branch/blob/path and recheck races without replacing previous snapshot',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-1000));assert.equal((await publish(c,old)).state,'published');const stat=fs.statSync(c.outputFile);
 const bytes=encode(snap());
 for(const opts of [
  {repo:{...fakeRepo,id:repositoryId+1}},{repo:{...fakeRepo,full_name:'wrong/fixture-mailbox'}},{repo:{...fakeRepo,private:false,visibility:'public'}},
  {repo:{...fakeRepo,visibility:'internal'}},{repo:{...fakeRepo,default_branch:'other'}},{repo:{...fakeRepo,archived:true}},{repo:{...fakeRepo,disabled:true}},
  {secondRepo:{...fakeRepo,private:false,visibility:'public'}},{branch:{name:'other',commit:{sha:'b'.repeat(64)}}},
  {branch:{name:defaultBranch,commit:{sha:'bad-ref'}}},{secondBranch:{name:defaultBranch,commit:{sha:'c'.repeat(64),commit:{tree:{sha:'c'.repeat(64)}}}}},
  {secondBranch:{name:defaultBranch,commit:{sha:'b'.repeat(64),commit:{tree:{sha:'e'.repeat(64)}}}}},
  {binding:{repositoryId:repositoryId+1}},{binding:{repository:'wrong/mailbox'}},{binding:{ref:'c'.repeat(64)}},
  {blob:{path:'other.json'}},{blob:{name:'wrong.json'}},{blob:{type:'symlink'}},{blob:{encoding:'none'}},
  {blob:{sha:'c'.repeat(64)}},{blob:{sha:'c'.repeat(40)}},{blob:{size:bytes.length+1}},{blob:{content:'@@@@'}},
  {blob:{content:bytes.toString('base64')+'='}},{blob:{content:' '+bytes.toString('base64')}}] as Overrides[]){
  assert.deepEqual(await publish(c,bytes,NOW,opts),{state:'refused',reason:'mailbox-unavailable-or-invalid'});preserved(c,old,stat);
 }
 const failing=synthetic(bytes).api;failing.file=async()=>{throw Error('synthetic private details');};
 assert.deepEqual(await publishObservationMailboxOnce(c,failing,()=>NOW),{state:'refused',reason:'mailbox-unavailable-or-invalid'});preserved(c,old,stat);
}));
test('immutable tree proof rejects dereferenced symlink, executable, submodule and path collisions',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-1000));assert.equal((await publish(c,old)).state,'published');const stat=fs.statSync(c.outputFile);
 const bytes=encode(snap()),dir={path:'observations',mode:'040000',type:'tree',sha:'d'.repeat(64)},
 leaf={path:mailboxPath,mode:'100644',type:'blob',sha:digest(bytes,64)};
 // A Contents response can look exactly like a regular file even when the
 // immutable path is a symlink. Refuse before calling Contents or provenance.
 for(const opts of [
  {treeEntries:[dir,{...leaf,mode:'120000'}]},
  {treeEntries:[dir,{...leaf,mode:'100755'}]},
  {treeEntries:[dir,{...leaf,mode:'160000',type:'commit'}]},
  {treeEntries:[{...dir,mode:'120000',type:'blob'},leaf]},
  {treeEntries:[dir,{...leaf,path:mailboxPath+'.backup'}]},
  {treeEntries:[dir,dir]},{treeEntries:[dir,leaf,leaf]},
  {treeEntries:[dir,{...leaf,sha:'a'.repeat(64)}]},
  {tree:{repositoryId:repositoryId+1}},{tree:{ref:'a'.repeat(64)}},
  {tree:{path:'other.json'}},{tree:{rootTreeSha:'bad'}},{tree:{rootTreeSha:'e'.repeat(64)}},
 ] as Overrides[]){
  const fake=synthetic(bytes,opts);
  assert.deepEqual(await publishObservationMailboxOnce(c,fake.api,()=>NOW),{state:'refused',reason:'mailbox-unavailable-or-invalid'});
  preserved(c,old,stat);
  if(opts.treeEntries?.some((entry:any)=>entry.mode==='120000'))assert.ok(!fake.calls.includes('file'),'symlink rejected before dereferencing Contents');
 }
}));
test('independent publisher attestation must match pinned method, authority and exact content identity',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-1000));assert.equal((await publish(c,old)).state,'published');const stat=fs.statSync(c.outputFile);
 const bytes=encode(snap());
 for(const proof of [
  {verified:false},{authorityRef:'e'.repeat(64)},{method:'signed-snapshot'},{repository:'another/mailbox'},
  {repositoryId:repositoryId+1},{branch:'other'},{ref:'e'.repeat(64)},{path:'other.json'},
  {blobSha:'e'.repeat(64)},{contentSha256:'e'.repeat(64)},{extra:'claimed provenance'}
 ]){
  assert.deepEqual(await publish(c,bytes,NOW,{proof}),{state:'refused',reason:'mailbox-unavailable-or-invalid'});preserved(c,old,stat);
 }
 const noProof=synthetic(bytes).api;noProof.publisherProvenance=async()=>null;
 assert.equal((await publishObservationMailboxOnce(c,noProof,()=>NOW)).state,'refused');preserved(c,old,stat);
 const signed={...c,publisherProvenanceMethod:'signed-snapshot' as const};
 // This verifies the generic attestation contract, not an actual signature.
 assert.equal((await publish(signed,bytes)).state,'published');preserved(c,bytes);
}));
test('strict remote UTF-8/JSON/schema/opaque aliases/limits/future time',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-1000));assert.equal((await publish(c,old)).state,'published');const stat=fs.statSync(c.outputFile);
 const good=encode(snap()).toString('utf8');
 const bad=[
  Buffer.from([0xc3,0x28]),Buffer.from('\uFEFF'+good),Buffer.from(good+'{}'),
  Buffer.from(good.replace('"schemaVersion":1','"schemaVersion":1,"\\u0073chemaVersion":1')),
  Buffer.from(good.replace('"view":true','"view":false,"\\u0076iew":true')),
  encode({...snap(),schemaVersion:2}),encode({...snap(),providerSessionId:'synthetic-raw-provider-id'}),
  encode(snap(NOW,[{...row(),source:'unknown'}])),encode(snap(NOW,[{...row(),alias:'raw-provider-id'}])),
  encode(snap(NOW,[{...row(),alias:'00000000-0000-0000-0000-000000000001'}])),
  encode(snap(NOW,[{...row(),revision:'raw-provider-revision'}])),
  encode(snap(NOW,[{...row(),project:'ghp_synthetic_example_token'}])),
  encode(snap(NOW,[{...row(),project:'https://synthetic.invalid/path'}])),
  encode(snap(NOW,[{...row(),capabilities:{...row().capabilities,message:'true'}}])),
  encode(snap(NOW,[row(),row()])),encode(snap(NOW,Array.from({length:201},()=>({...row(),alias:randomUUID()})))),
  encode(snap(NOW+1)),encode(snap(NOW,[row(NOW+1)])),Buffer.alloc(192*1024+1,32)
 ];
 for(const raw of bad){assert.equal((await publish(c,raw)).state,'refused');preserved(c,old,stat);}
}));
test('monotonic capture and exact same-time/per-alias conflict rejection',()=>withRoot(async(_root,c)=>{
 const old=encode(snap(NOW-1000,[row(NOW-2000)]));assert.equal((await publish(c,old)).state,'published');const stat=fs.statSync(c.outputFile);
 for(const raw of [encode(snap(NOW-2000)),encode(snap(NOW-1000,[{...row(NOW-2000),state:'waiting'}])),
  encode(snap(NOW,[row(NOW-3000)])),encode(snap(NOW,[{...row(NOW-2000),revision:'c'.repeat(64)}]))]){
  assert.deepEqual(await publish(c,raw),{state:'refused',reason:'local-protection-or-rollback'});preserved(c,old,stat);
 }
 const newCapture=encode(snap(NOW,[row(NOW-2000)]));assert.equal((await publish(c,newCapture)).state,'published');preserved(c,newCapture);
}));
test('protected output path, UID, exclusive lane and symlink/hardlink/mode refusal',()=>withRoot(async(root,c)=>{
 const raw=encode(snap());const sibling=path.join(root,'unrelated','target.json');fs.writeFileSync(sibling,'do not replace',{mode:0o600});
 const badConfig=[{...c,publisherUid:c.publisherUid+1},{...c,readerGid:c.readerGid+1},{...c,publisherAuthorityRef:'raw-user-id'},{...c,outputFile:'relative.json'},
  {...c,outputFile:path.join(root,'unrelated','target.json')},{...c,outputFile:path.dirname(c.outputFile)+'/../snapshot.json'},
  {...c,mailboxPath:'../observations/sessions.json'},{...c,mailboxPath:'https://synthetic.invalid/sessions.json'},
  {...c,defaultBranch:'../main'},{...c,excludedRoots:[root]}];
 for(const input of badConfig)assert.equal((await publish(input,raw)).state,'refused');
 assert.equal(fs.readFileSync(sibling,'utf8'),'do not replace');assert.equal(fs.existsSync(c.outputFile),false);
 const parent=path.dirname(c.outputFile),dirLink=path.join(root,'dir-link');fs.symlinkSync(parent,dirLink,'dir');
 assert.equal((await publish({...c,outputFile:path.join(dirLink,'snapshot.json')},raw)).state,'refused');
 assert.equal((await publish({...c,excludedRoots:[dirLink]},raw)).state,'refused');
 fs.chmodSync(root,0o777);assert.equal((await publish(c,raw)).state,'refused');fs.chmodSync(root,0o700);assert.equal((await publish(c,raw)).state,'refused');fs.chmodSync(root,0o750);
 for(const mode of [0o755,0o700,0o2750]){fs.chmodSync(parent,mode);assert.equal((await publish(c,raw)).state,'refused');}fs.chmodSync(parent,0o750);
 fs.symlinkSync(sibling,c.outputFile);assert.equal((await publish(c,raw)).state,'refused');assert.equal(fs.readFileSync(sibling,'utf8'),'do not replace');fs.unlinkSync(c.outputFile);
 fs.linkSync(sibling,c.outputFile);assert.equal((await publish(c,raw)).state,'refused');fs.unlinkSync(c.outputFile);
 for(const mode of [0o644,0o660,0o600,0o650]){fs.writeFileSync(c.outputFile,raw,{mode:0o600});fs.chmodSync(c.outputFile,mode);assert.equal((await publish(c,raw)).state,'refused');fs.unlinkSync(c.outputFile);}
 fs.writeFileSync(c.outputFile,'malformed',{mode:0o600});fs.chmodSync(c.outputFile,0o640);assert.equal((await publish(c,raw)).state,'refused');assert.equal(fs.readFileSync(c.outputFile,'utf8'),'malformed');fs.unlinkSync(c.outputFile);
 const lock=path.join(parent,'.snapshot.json.publish-lock');fs.mkdirSync(lock,{mode:0o700});
 assert.equal((await publish(c,raw)).state,'refused');assert.ok(fs.existsSync(lock));assert.equal(fs.existsSync(c.outputFile),false);fs.rmdirSync(lock);
 assert.equal((await publish(c,raw)).state,'published');
}));
test('delayed older intake cannot replace newer snapshot; concurrent process lock and bounded final state',()=>withRoot(async(root,c)=>{
 const old=encode(snap(NOW-1000)),fresh=encode(snap());
 const slow=publish(c,old,NOW,{delayMs:30}),fast=publish(c,fresh);
 assert.equal((await fast).state,'published');assert.equal((await slow).state,'refused');preserved(c,fresh);
 fs.unlinkSync(c.outputFile);
 function child(kind:'old'|'new'):Promise<string>{
  return new Promise((resolve,reject)=>{
   const p=spawn(process.execPath,[__filename,'--fixture-child',root,kind],{stdio:['ignore','pipe','pipe']});
   let out='',err='';p.stdout.on('data',d=>out+=String(d));p.stderr.on('data',d=>err+=String(d));
   p.once('error',reject);p.once('exit',code=>code===0?resolve(out.trim()):reject(Error('Fixture child failed: '+err)));
  });
 }
 const results=await Promise.all([child('old'),child('new')]);
 assert.ok(results.includes('published'),'at least one concurrent publisher succeeded');
 const current=fs.readFileSync(c.outputFile);assert.ok(current.equals(old)||current.equals(fresh));
 assert.ok(['published','unchanged'].includes((await publish(c,fresh)).state));
 preserved(c,fresh);assert.equal((await publish(c,old)).state,'refused');preserved(c,fresh);
 assert.deepEqual(fs.readdirSync(path.dirname(c.outputFile)),['snapshot.json']);
}));
async function main(){
 if(process.platform!=='linux'||typeof process.getuid!=='function'){
  const api=synthetic(encode(snap())).api;
  assert.deepEqual(await publishObservationMailboxOnce({},api,()=>NOW),{state:'refused',reason:'invalid-configuration'});
  console.log('Protected mailbox publication unavailable on this platform (fail closed).');return;
 }
 if(process.argv[2]==='--fixture-child'){
  const c=config(process.argv[3]),bytes=encode(snap(process.argv[4]==='old'?NOW-1000:NOW));
  console.log((await publish(c,bytes)).state);return;
 }
 for(const t of tests){await t.run();console.log('PASS '+t.name);}
 console.log('Observation mailbox tests: '+tests.length+' passed (synthetic reads, real protected local files and race).');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
