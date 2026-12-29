import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {MAX_ARTIFACT_BYTES,MAX_METADATA_BYTES,ArtifactReceipt,createLocalArtifactAuthenticator,canonicalReceipt,identityBinding,parseArtifactReceipt,verifyArtifactReceipt} from './artifactMetadata';
import {ArtifactRegistry,RegistryConfig} from './artifactRegistry';

const NOW=Date.parse('2026-01-01T10:00:00.000Z'),HOUR=3600000,DAY=24*HOUR;
const at=(ms:number)=>new Date(NOW+ms).toISOString();
const uuid=(n:number)=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const key=createLocalArtifactAuthenticator(Buffer.alloc(32,7)); // synthetic, never deploy
const hex=(c:string)=>c.repeat(64);
function fixture():ArtifactReceipt{return {schemaVersion:1,kind:'verified-test-build-metadata',
 identity:{artifactId:uuid(1),requestId:uuid(2),repositoryId:'1234',revision:'a'.repeat(40),platform:'windows-x64',filename:'build-win-x64.zip',bytes:12345,sha256:hex('b'),backend:'private-drive',objectRef:uuid(3)},
 exportReceiptRef:hex('c'),testReceiptRef:hex('d'),publisherRef:hex('e'),authorizationRef:hex('f'),
 exportedAt:at(-HOUR),testedAt:at(-30000),availabilityCheckedAt:at(-1000),registeredAt:at(0),expiresAt:at(DAY),retainUntil:at(7*DAY)};}
function proof(r:ArtifactReceipt){return {identityBinding:identityBinding(r.identity),exportReceiptRef:r.exportReceiptRef,testReceiptRef:r.testReceiptRef,publisherRef:r.publisherRef,authorizationRef:r.authorizationRef,exportProducerRef:hex('1'),testReviewerRef:hex('2'),exportedAt:r.exportedAt,testedAt:r.testedAt,availabilityCheckedAt:r.availabilityCheckedAt,exportSucceeded:true,testsPassed:true,independentReviewVerified:true,privateObjectVerified:true,publisherAuthorized:true};}
const signature=(r:ArtifactReceipt)=>({payload:r,signature:key.sign(JSON.stringify(r))});
const auth='synthetic verified owner';
const tests:{name:string;run:()=>void}[]=[];
const test=(name:string,run:()=>void)=>tests.push({name,run});
function withRoot(run:(dir:string)=>void){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'artifact-metadata-fixture-'));try{run(dir);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function config(dir:string):RegistryConfig{return {privateRoot:dir,excludedRoots:[],authenticator:key,verifyEvidence:proof,verifyViewer:v=>v===auth,clock:()=>NOW};}
function open(dir:string,opts:Partial<RegistryConfig>={}){return new ArtifactRegistry({...config(dir),...opts});}
const recordPath=(dir:string,id=uuid(1))=>path.join(dir,id+'.json');
function put(dir:string,r:ArtifactReceipt,id=r.identity.artifactId){fs.writeFileSync(recordPath(dir,id),JSON.stringify(signature(r)),{flag:'wx',mode:0o600});}
test('exact manifest schema, bounded IDs/filename/size, no URLs, keys or extra fields',()=>{
 const r=fixture();
 assert.deepEqual(parseArtifactReceipt(r),r);
 assert.throws(()=>parseArtifactReceipt({...r,downloadUrl:'https://synthetic.invalid'}));
 for(const bad of [
  {artifactId:'../artifact'},{artifactId:r.identity.requestId},{requestId:'00000000-0000-0000-0000-000000000001'},
  {repositoryId:'name/private'},{revision:'main'},{revision:'0'.repeat(40)},{platform:'other'},
  {filename:'../build.zip'},{filename:'https://synthetic.invalid/b.zip'},{filename:'build/zip'},
  {filename:'hidden-token?x=sample.zip'},{filename:'github_pat_example.zip'},{filename:'exact..zip'},
  {filename:'a'.repeat(120)+'.zip'},{filename:'run.sh'},{bytes:0},{bytes:1.5},{bytes:Infinity},{bytes:MAX_ARTIFACT_BYTES+1},
  {sha256:'0'.repeat(64)},{sha256:'bad'},{backend:'public-link'},{objectRef:'https://synthetic.invalid/object'},{objectRef:r.identity.artifactId},{objectRef:'../private'},
  {objectUrl:'https://synthetic.invalid'}
 ])assert.throws(()=>parseArtifactReceipt({...r,identity:{...r.identity,...bad}}));
 for(const bad of [{testedAt:at(-2*HOUR)},{registeredAt:at(-2000)},{expiresAt:at(-1)},{expiresAt:at(8*DAY)},{retainUntil:at(1)},{retainUntil:at(31*DAY)},{availabilityCheckedAt:at(-2*HOUR)},{testReceiptRef:r.exportReceiptRef}])assert.throws(()=>parseArtifactReceipt({...r,...bad}));
 assert.throws(()=>verifyArtifactReceipt(signature(r),key,proof,NOW-1));
 assert.throws(()=>verifyArtifactReceipt(signature(r),key,proof,NaN));
});
test('signature binds exact manifest including platform/object/revision/bytes/filename and references',()=>{
 const r=fixture(),signed=signature(r);
 assert.equal(verifyArtifactReceipt(signed,key,proof,NOW).status.state,'verified-metadata');
 for(const bad of [{revision:hex('a')},{filename:'different.zip'},{bytes:54321},{objectRef:uuid(4)},{backend:'vpn-local'},{sha256:hex('a')},{platform:'linux-x64'}]){
  assert.throws(()=>verifyArtifactReceipt({...signed,payload:{...r,identity:{...r.identity,...bad}}},key,proof,NOW));
 }
 assert.throws(()=>verifyArtifactReceipt({...signed,payload:{...r,testReceiptRef:hex('3')}},key,proof,NOW));
 assert.throws(()=>verifyArtifactReceipt(signed,createLocalArtifactAuthenticator(Buffer.alloc(32,3)),proof,NOW));
 assert.equal(canonicalReceipt(r),JSON.stringify(r));
});
test('protected external proof must exactly bind identity, refs, actor, time, independent pass and owner grant',()=>{
 const r=fixture(),signed=signature(r),p=proof(r);
 for(const bad of [
  {identityBinding:hex('7')},{exportReceiptRef:hex('7')},{testReceiptRef:hex('7')},{publisherRef:hex('7')},{authorizationRef:hex('7')},
  {testReviewerRef:p.exportProducerRef},{exportSucceeded:false},{testsPassed:false},{privateObjectVerified:false},{independentReviewVerified:false},{publisherAuthorized:false},
  {exportedAt:at(-100)},{testedAt:at(-10)},{availabilityCheckedAt:at(1)},{url:'https://synthetic.invalid'}
 ])assert.throws(()=>verifyArtifactReceipt(signed,key,()=>({...p,...bad}),NOW));
 assert.throws(()=>verifyArtifactReceipt(signed,key,()=>undefined,NOW));
 let called=false;assert.throws(()=>verifyArtifactReceipt({...signed,signature:hex('9')},key,()=>{called=true;return p;},NOW));assert.equal(called,false);
});
test('owner authorization precedes file and evidence access; safe projection omits private route',()=>withRoot(dir=>{
 put(dir,fixture());let seen=0;
 const r=open(dir,{verifyEvidence:x=>{seen++;return proof(x);}});
 assert.throws(()=>r.list('machine'));assert.equal(seen,0);
 assert.throws(()=>r.get('agent-output',uuid(1)));assert.equal(seen,0);
 const s=r.get(auth,uuid(1))!;
 assert.equal(s.downloadable,false);assert.equal(s.state,'verified-metadata');assert.equal(s.bytes,12345);
 const published=JSON.stringify(s);
 for(const field of ['objectRef','backend','publisherRef','authorizationRef','exportReceiptRef','testReceiptRef','downloadUrl'])assert.ok(!published.includes(field));
 assert.equal(r.get(auth,uuid(999)),undefined);
 assert.throws(()=>r.get(auth,'../artifact'));
}));
test('lifecycle projection stale, expired and retention-ended with no deletion or links',()=>withRoot(dir=>{
 put(dir,fixture());
 for(const [now,state] of [[NOW,'verified-metadata'],[NOW+HOUR,'stale-metadata'],[NOW+DAY,'expired'],[NOW+7*DAY,'retention-ended']] as const){
  const r=open(dir,{clock:()=>now});const [s]=r.list(auth);assert.equal(s.state,state);assert.equal(s.downloadable,false);
  assert.ok(fs.existsSync(recordPath(dir)));
 }
}));
test('long, backward or expiry-crossing scan never emits stale status',()=>withRoot(dir=>{
 put(dir,fixture());
 for(const samples of [[NOW,NOW+5001],[NOW,NOW-1],[NOW+DAY-1,NOW+DAY]]){
  let i=0;assert.throws(()=>open(dir,{clock:()=>samples[Math.min(i++,1)]}).list(auth),/scan/);
 }
}));
test('duplicate artifact filename mismatch, reused request and object aliases fail closed',()=>{
 for(const bad of ['filename','request','object'])withRoot(dir=>{
  const r=fixture();put(dir,r);
  const x:ArtifactReceipt={...r,identity:{...r.identity,artifactId:uuid(4),requestId:uuid(5),objectRef:uuid(6)}};
  if(bad==='request')x.identity.requestId=r.identity.requestId;
  if(bad==='object')x.identity.objectRef=r.identity.objectRef;
  put(dir,x,bad==='filename'?uuid(7):x.identity.artifactId);
  assert.throws(()=>open(dir).list(auth));
 });
});
test('symlink, hardlink, chmod, malformed/oversize/duplicate JSON and unknown entry fail closed',()=>{
 for(const bad of ['symlink','hardlink','chmod','invalid','large','duplicate','tamper','unknown'])withRoot(dir=>{
  const r=fixture(),p=recordPath(dir);put(dir,r);
  if(bad==='symlink'){fs.unlinkSync(p);fs.symlinkSync('/nonexistent',p);}
  if(bad==='hardlink')fs.linkSync(p,path.join(dir,'alias'));
  if(bad==='chmod')fs.chmodSync(p,0o644);
  if(bad==='invalid')fs.writeFileSync(p,Buffer.from([0xff]));
  if(bad==='large')fs.writeFileSync(p,Buffer.alloc(MAX_METADATA_BYTES+1,32));
  if(bad==='duplicate')fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('"signature":','"signature":"'+hex('8')+'","signature":'));
  if(bad==='tamper')fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('build-win-x64.zip','wrong.zip'));
  if(bad==='unknown')fs.writeFileSync(path.join(dir,'unknown'),'',{mode:0o600});
  assert.throws(()=>open(dir).list(auth));
 });
});
test('protected directory mode, explicit exclusion, overlap and record-count limits',()=>withRoot(dir=>{
 assert.throws(()=>open(dir,{excludedRoots:undefined}));assert.throws(()=>open(dir,{excludedRoots:[path.join(dir,'queue')]}));
 fs.chmodSync(dir,0o755);assert.throws(()=>open(dir));fs.chmodSync(dir,0o700);
 for(let i=1;i<=1001;i++)fs.writeFileSync(recordPath(dir,uuid(i)),'x',{mode:0o600});
 assert.throws(()=>open(dir).list(auth),/capacity/);
}));
for(const t of tests){t.run();console.log('PASS '+t.name);}
console.log(tests.length+' fixture groups passed; no actual build or backend access.');
