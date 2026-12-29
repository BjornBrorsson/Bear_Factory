import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {spawn} from 'child_process';
import type {SessionObservationSnapshot} from '../dashboard/sessionObservations';
import {createLocalAuthenticator,freshRoute,makeEnvelope,parseMessageRequest,parseMessageRequestJson,verifyEnvelope} from './protocol';
import type {MessageRequest,OwnerProvenance,SafeRoute} from './protocol';
import {SessionMessageStore} from './store';
import type {MessageStoreConfig} from './store';

const NOW=Date.parse('2026-01-01T10:00:00.000Z');
const ID='00000000-0000-4000-8000-000000000001',alias='00000000-0000-4000-8000-000000000002';
const rev='a'.repeat(64),binding='b'.repeat(64),policy='c'.repeat(64);
const auth=createLocalAuthenticator(Buffer.alloc(32,7)); // synthetic, never deploy
const iso=(n:number)=>new Date(n).toISOString();
const message:MessageRequest={requestId:ID,alias,expectedRevision:rev,text:'Continue the existing task with these notes.\nReview the tests. 🐻'};
const owner:OwnerProvenance={authority:'owner-browser',ownerRef:'d'.repeat(64),authorizationRef:'e'.repeat(64),authorizedUntil:iso(NOW+1_000_000)};
function route():SafeRoute{return {alias,revision:rev,source:'dot',routeBinding:binding,policyRevision:policy,messageOnly:true,noWake:true,noAdditionalSpend:true};}
function snapshot():SessionObservationSnapshot{return {configured:true,available:true,capturedAt:iso(NOW-500),stale:false,rows:[{alias,revision:rev,source:'dot',state:'running',lastReportedState:'running',lastSeenAt:iso(NOW-500),freshness:'fresh',capabilities:{view:true,message:true,pause:false,resume:false}}]};}
function provision():string{const root=fs.mkdtempSync(path.join(os.tmpdir(),'session-message-tests-'));for(const d of ['requests','decisions','receipts'])fs.mkdirSync(path.join(root,d),{mode:0o700});return root;}
let fixtureTime=NOW;
function at<T>(time:number,fn:()=>T):T{const before=fixtureTime;fixtureTime=time;try{return fn();}finally{fixtureTime=before;}}
function config(root:string):MessageStoreConfig{return {privateRoot:root,excludedRoots:[],clock:()=>fixtureTime,authenticator:auth,verifyOwner:ctx=>ctx==='synthetic-verified owner'?owner:undefined,resolveRoute:()=>route()};}
function open(root:string,overrides:Partial<MessageStoreConfig>={}){return new SessionMessageStore({...config(root),...overrides});}
const consent='synthetic-verified owner';
const file=(root:string,lane:string)=>path.join(root,lane,ID+'.json');
const envelope=(root:string)=>verifyEnvelope(JSON.parse(fs.readFileSync(file(root,'requests'),'utf8')),auth);
function intake(s:SessionMessageStore,snap=snapshot(),now=NOW){return at(now,()=>s.intake(message,consent,snap));}
const tests:{name:string;run:()=>void|Promise<void>}[]=[];
const test=(name:string,run:()=>void|Promise<void>)=>tests.push({name,run});
function withRoot(run:(root:string)=>void){const root=provision();try{run(root);}finally{fs.rmSync(root,{recursive:true,force:true});}}
test('strict request JSON, duplicate decoded keys, known field set, fatal UTF-8',()=>{
 assert.deepEqual(parseMessageRequestJson(Buffer.from(JSON.stringify(message))),message);
 assert.throws(()=>parseMessageRequestJson(Buffer.from(JSON.stringify(message).replace('}',',"\\u0072equestId":"'+ID+'"}'))));
 assert.throws(()=>parseMessageRequestJson(Buffer.concat([Buffer.from(JSON.stringify(message)),Buffer.from([0xff])])));
 assert.throws(()=>parseMessageRequestJson(Buffer.from(JSON.stringify(message)+'{}')));
 assert.throws(()=>parseMessageRequestJson(Buffer.from('\uFEFF'+JSON.stringify(message))));
 for(const extra of ['command','providerId','owner','route','expiresAt','__proto__'])assert.throws(()=>parseMessageRequest({...message,[extra]:'forged'}));
 assert.throws(()=>parseMessageRequestJson(Buffer.from('{"requestId":[],"alias":"x"}')));
 assert.throws(()=>parseMessageRequestJson(Buffer.alloc(16385,32)));
 for(const text of ['','   ','x\u0000y','x\u202ey','x\uD800y','x\t','a'.repeat(2001),'ä'.repeat(3000),'github_pat_abcdefghijklmnop'])assert.throws(()=>parseMessageRequest({...message,text}));
 assert.throws(()=>parseMessageRequest({...message,requestId:'../queue'}));
 for(const field of ['requestId','alias'])for(const bad of ['00000000-0000-0000-0000-000000000001','00000000-0000-4000-7000-000000000001'])assert.throws(()=>parseMessageRequest({...message,[field]:bad}));
});
test('exported helpers enforce safe route and owner provenance at runtime',()=>{
 for(const bad of [{...route(),noWake:false},{...route(),noAdditionalSpend:false},{...route(),messageOnly:false},{...route(),providerId:'synthetic'}]){
  assert.throws(()=>freshRoute(message,snapshot(),bad,NOW));
  assert.throws(()=>makeEnvelope(message,owner,snapshot(),bad,NOW));
 }
 assert.throws(()=>freshRoute({...message,alias:'00000000-0000-0000-0000-000000000002'},snapshot(),route(),NOW));
 assert.throws(()=>makeEnvelope(message,{...owner,authority:'machine'},snapshot(),route(),NOW));
 assert.equal(makeEnvelope(message,owner,snapshot(),route(),NOW).expiresAt,iso(NOW+120_000));
});
test('authorization precedes dedup and route resolution',()=>withRoot(root=>{
 let routes=0;const s=open(root,{resolveRoute:()=>{routes++;return route();}});
 assert.throws(()=>s.intake(message,'provider-output',snapshot()));assert.equal(routes,0);
 intake(s);assert.equal(routes,1);
 assert.throws(()=>s.intake(message,'provider-output',snapshot()));assert.equal(routes,1);
 const later={...owner,ownerRef:'f'.repeat(64)};
 const different=open(root,{verifyOwner:()=>later});assert.throws(()=>intake(different));assert.equal(routes,1);
 const machine=open(root,{verifyOwner:()=>({...owner,authority:'machine'})});assert.throws(()=>intake(machine));
}));
test('observation and route fail closed',()=>withRoot(root=>{
 const s=open(root);
 for(const bad of [
  {...snapshot(),available:false},{...snapshot(),stale:true},{...snapshot(),capturedAt:iso(NOW+1)},
  {...snapshot(),rows:[]},{...snapshot(),rows:[...snapshot().rows,...snapshot().rows]},
  {...snapshot(),rows:[{...snapshot().rows[0],lastSeenAt:iso(NOW-300_000)}]},
  {...snapshot(),rows:[{...snapshot().rows[0],state:'waiting'}]},
  {...snapshot(),rows:[{...snapshot().rows[0],lastReportedState:'unknown'}]},
  {...snapshot(),rows:[{...snapshot().rows[0],state:'paused'}]},
  {...snapshot(),rows:[{...snapshot().rows[0],state:'completed'}]},
  {...snapshot(),rows:[{...snapshot().rows[0],freshness:'stale'}]},
  {...snapshot(),rows:[{...snapshot().rows[0],capabilities:{...snapshot().rows[0].capabilities,message:null}}]},
  {...snapshot(),rows:[{...snapshot().rows[0],revision:'0'.repeat(64)}]}
 ])assert.throws(()=>intake(s,bad as SessionObservationSnapshot));
 for(const bad of [{...route(),noWake:false},{...route(),noAdditionalSpend:false},{...route(),messageOnly:false},{...route(),source:'provider'},{...route(),alias:ID},{...route(),revision:'0'.repeat(64)},{...route(),providerId:'synthetic'}]){
  assert.throws(()=>intake(open(root,{resolveRoute:()=>bad})));
 }
 assert.equal(fs.readdirSync(path.join(root,'requests')).length,0);
}));
test('idempotent exact retry cannot extend expiry or switch route/message',()=>withRoot(root=>{
 const s=open(root),first=intake(s);assert.equal(first.duplicate,false);
 const before=fs.readFileSync(file(root,'requests'),'utf8');
 const changed=open(root,{resolveRoute:()=>({...route(),routeBinding:'0'.repeat(64)})});
 const again=at(NOW+30_000,()=>changed.intake(message,consent,{...snapshot(),available:false}));
 assert.equal(again.duplicate,true);assert.equal(again.requestedAt,first.requestedAt);assert.equal(again.expiresAt,first.expiresAt);
 assert.equal(fs.readFileSync(file(root,'requests'),'utf8'),before);
 assert.throws(()=>at(NOW+30_000,()=>changed.intake({...message,text:'different'},consent,snapshot())));
 assert.throws(()=>at(NOW+30_000,()=>changed.intake({...message,expectedRevision:'0'.repeat(64)},consent,snapshot())));
 assert.throws(()=>intake(open(root,{verifyOwner:()=>({...owner,authority:'owner-dot'})})));
}));
test('expiry is min of owner authorization, observation and lane TTL',()=>withRoot(root=>{
 const s=open(root,{verifyOwner:()=>({...owner,authorizedUntil:iso(NOW+3_000)})});
 const first=intake(s);assert.equal(first.expiresAt,iso(NOW+3_000));
 // No worker decision yet: state is still queued but the visible deadline
 // is already overdue. It is not currently dispatchable or approved.
 const overdue=at(NOW+3_001,()=>s.getStatus(ID));
 assert.equal(overdue?.state,'queued');assert.equal(overdue?.expiresAt,first.expiresAt);
 const c=at(NOW+3_000,()=>s.claimForDelivery(ID,snapshot()));
 assert.equal(c.state,'not-claimed');if(c.state==='not-claimed')assert.equal(c.status.state,'expired');
 assert.equal(s.getStatus(ID)?.state,'expired');
 assert.equal(at(NOW+3_100,()=>s.claimForDelivery(ID,snapshot())).state,'not-claimed');
}));
test('exact observation window limits request lifetime',()=>withRoot(root=>{
 const nearExpiry={...snapshot(),capturedAt:iso(NOW-295_000),rows:[{...snapshot().rows[0],lastSeenAt:iso(NOW-295_000)}]};
 const s=open(root);assert.equal(intake(s,nearExpiry).expiresAt,iso(NOW+5_000));
}));
test('worker independently rechecks source, current route and policy epoch',()=>{
 for(const bad of [{...route(),routeBinding:'0'.repeat(64)},{...route(),policyRevision:'0'.repeat(64)},{...route(),source:'provider'},{...route(),noWake:false}])withRoot(root=>{
  intake(open(root));const worker=open(root,{resolveRoute:()=>bad});
  const result=at(NOW+10,()=>worker.claimForDelivery(ID,snapshot()));
  assert.equal(result.state,'not-claimed');if(result.state==='not-claimed')assert.equal(result.status.state,'blocked');
  assert.equal(at(NOW+20,()=>open(root).claimForDelivery(ID,snapshot())).state,'not-claimed');
 });
});
test('clock rechecked after route resolution and durable claim I/O',()=>{
 withRoot(root=>{
  intake(open(root));const times=[NOW+1,NOW+120_000];
  const worker=open(root,{clock:()=>times.shift()??NOW+120_000});
  const result=worker.claimForDelivery(ID,snapshot());assert.equal(result.state,'not-claimed');
  if(result.state==='not-claimed')assert.equal(result.status.state,'expired');
 });
 withRoot(root=>{
  intake(open(root));const times=[NOW+1,NOW+2,NOW+120_000];
  const worker=open(root,{clock:()=>times.shift()??NOW+120_000});
  const result=worker.claimForDelivery(ID,snapshot());assert.equal(result.state,'not-claimed');
  if(result.state==='not-claimed')assert.equal(result.status.state,'delivery-uncertain');
  assert.equal(at(NOW+3,()=>open(root).claimForDelivery(ID,snapshot())).state,'not-claimed');
 });
});
test('authenticated claim and accepted acknowledgement are distinct from delivery; no retries',()=>withRoot(root=>{
 const s=open(root);const first=intake(s);assert.equal(first.expiresAt,iso(NOW+120_000));
 const claim=at(NOW+10,()=>s.claimForDelivery(ID,snapshot()));assert.equal(claim.state,'claimed');if(claim.state!=='claimed')throw Error('Missing claim');
 assert.equal(claim.envelope.request.text,message.text);assert.equal(s.getStatus(ID)?.state,'delivery-uncertain');
 assert.equal(at(NOW+20,()=>open(root).claimForDelivery(ID,snapshot())).state,'not-claimed');
 assert.throws(()=>at(NOW+25,()=>s.recordOutcome(ID,alias,'provider-accepted','acknowledged',binding)));
 assert.throws(()=>at(NOW+25,()=>s.recordOutcome(ID,claim.claim.claimId,'provider-accepted','acknowledged',null)));
 assert.throws(()=>at(NOW+125_000,()=>s.recordOutcome(ID,claim.claim.claimId,'expired','expired',null)));
 const status=at(NOW+25,()=>s.recordOutcome(ID,claim.claim.claimId,'provider-accepted','acknowledged',binding));
 assert.equal(status.state,'provider-accepted');
 assert.deepEqual(at(NOW+26,()=>s.recordOutcome(ID,claim.claim.claimId,'provider-accepted','acknowledged',binding)),status);
 assert.throws(()=>at(NOW+30,()=>s.recordOutcome(ID,claim.claim.claimId,'delivered','acknowledged',binding)));
 assert.equal(at(NOW+40,()=>s.claimForDelivery(ID,snapshot())).state,'not-claimed');
 const serialized=JSON.stringify(s.getStatus(ID));
 assert.ok(!serialized.includes(binding)&&!serialized.includes(rev)&&!serialized.includes(message.text)&&!serialized.includes('routeBinding'));
}));
test('crash or timeout is ambiguous and never grants another claim',()=>withRoot(root=>{
 const s=open(root);intake(s);
 const c=at(NOW+1,()=>s.claimForDelivery(ID,snapshot()));if(c.state!=='claimed')throw Error('Missing claim');
 const reopened=open(root);assert.equal(reopened.getStatus(ID)?.state,'delivery-uncertain');
 assert.equal(at(NOW+2,()=>reopened.claimForDelivery(ID,snapshot())).state,'not-claimed');
 assert.equal(at(NOW+3,()=>reopened.recordOutcome(ID,c.claim.claimId,'ambiguous','delivery-uncertain',null)).state,'ambiguous');
 assert.equal(at(NOW+4,()=>reopened.claimForDelivery(ID,snapshot())).state,'not-claimed');
}));
test('protected records fail closed on tampering, filename swap and symlink/hardlink',()=>{
 for(const attack of ['alter','duplicate','hardlink','symlink','chmod','swap','wrong-key'])withRoot(root=>{
  const s=open(root);intake(s);const p=file(root,'requests'),old=fs.readFileSync(p,'utf8');
  if(attack==='alter')fs.writeFileSync(p,old.replace('Review the tests.','Steal the tests.'));
  if(attack==='duplicate')fs.writeFileSync(p,old.replace('"signature":','"signature":"'+'0'.repeat(64)+'","signature":'));
  if(attack==='hardlink')fs.linkSync(p,path.join(root,'link'));
  if(attack==='symlink'){fs.renameSync(p,path.join(root,'outside'));fs.symlinkSync(path.join(root,'outside'),p);}
  if(attack==='chmod')fs.chmodSync(p,0o644);
  if(attack==='swap'){const another='00000000-0000-4000-8000-000000000009';fs.copyFileSync(p,path.join(root,'requests',another+'.json'));assert.throws(()=>s.getStatus(another));return;}
  if(attack==='wrong-key'){assert.throws(()=>open(root,{authenticator:createLocalAuthenticator(Buffer.alloc(32,8))}).getStatus(ID));return;}
  assert.throws(()=>at(NOW+1,()=>s.claimForDelivery(ID,snapshot())));
 });
});
test('tampered receipt or claim fails closed, not a fresh message',()=>{
 for(const lane of ['decisions','receipts'])withRoot(root=>{
  const s=open(root);intake(s);const c=at(NOW+1,()=>s.claimForDelivery(ID,snapshot()));if(c.state!=='claimed')throw Error('Missing claim');
  if(lane==='receipts')at(NOW+2,()=>s.recordOutcome(ID,c.claim.claimId,'provider-accepted','acknowledged',binding));
  const p=file(root,lane),raw=JSON.parse(fs.readFileSync(p,'utf8'));raw.payload.routeBinding='0'.repeat(64);fs.writeFileSync(p,JSON.stringify(raw));
  assert.throws(()=>s.getStatus(ID));assert.throws(()=>at(NOW+3,()=>s.claimForDelivery(ID,snapshot())));
 });
});
test('mode, lane overlap, busy and capacity guards',()=>withRoot(root=>{
 assert.throws(()=>open(root,{excludedRoots:undefined}));
 assert.throws(()=>open(root,{excludedRoots:[path.join(root,'tickets')]}));
 fs.chmodSync(path.join(root,'requests'),0o755);assert.throws(()=>open(root));
 fs.chmodSync(path.join(root,'requests'),0o700);
 const s=open(root);fs.mkdirSync(path.join(root,'requests','.publish-lock'),{mode:0o700});
 assert.throws(()=>intake(s));assert.equal(s.getStatus(ID),undefined);
 fs.rmdirSync(path.join(root,'requests','.publish-lock'));
 for(let i=0;i<1000;i++)fs.writeFileSync(path.join(root,'requests','dummy-'+i),'x',{mode:0o600});
 assert.throws(()=>intake(s));assert.equal(s.getStatus(ID),undefined);
}));
function child(root:string,mode:string):Promise<string>{return new Promise((resolve,reject)=>{
 const p=spawn(process.execPath,[__filename,'--fixture-child',root,mode],{stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';p.stdout.on('data',d=>stdout+=String(d));p.stderr.on('data',d=>stderr+=String(d));
 const timeout=setTimeout(()=>{p.kill();reject(Error('Fixture child timeout'));},10_000);
 p.on('error',e=>{clearTimeout(timeout);reject(e);});
 p.on('close',code=>{clearTimeout(timeout);if(code===0)resolve(stdout.trim());else reject(Error(stderr||'Fixture child failed'));});
});}
test('two actual competing processes can grant at most one claim',async()=>{
 const root=provision();try{
  const s=open(root);intake(s);
  const outputs=await Promise.all([child(root,'claim'),child(root,'claim')]);
  assert.equal(outputs.filter(v=>v==='claimed').length,1,outputs.join(','));
  assert.ok(outputs.every(v=>['claimed','not-claimed','busy'].includes(v)));
  assert.equal(at(NOW+20,()=>s.claimForDelivery(ID,snapshot())).state,'not-claimed');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('two actual competing intakes reserve one immutable request',async()=>{
 const root=provision();try{
  const outputs=await Promise.all([child(root,'intake'),child(root,'intake')]);
  assert.equal(outputs.filter(v=>v==='created').length,1,outputs.join(','));
  assert.ok(outputs.every(v=>['created','duplicate','busy'].includes(v)));
  const s=open(root),first=envelope(root);assert.equal(intake(s).duplicate,true);
  assert.equal(envelope(root).requestedAt,first.requestedAt);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
async function main(){
 if(process.argv[2]==='--fixture-child'){
  const s=open(process.argv[3]);
  try{if(process.argv[4]==='claim')console.log(at(NOW+1,()=>s.claimForDelivery(ID,snapshot())).state);
   else console.log(intake(s).duplicate?'duplicate':'created');}
  catch(e){if(String(e).includes('lane busy'))console.log('busy');else if(String(e).includes('Unsafe private message record'))console.log('busy');else throw e;}
  return;
 }
 for(const t of tests){await t.run();console.log('PASS '+t.name);}
 console.log(tests.length+' fixture cases passed; no actual messaging or provider calls.');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
