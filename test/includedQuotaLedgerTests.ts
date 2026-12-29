import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {spawn} from 'node:child_process';
import {IncludedQuotaLedger,QuotaLedgerConfig,ReservationRequest} from '../src/orchestrator/policy/includedQuotaLedger';
import {IncludedQuotaPolicy} from '../src/orchestrator/policy/includedQuotaPacing';

const NOW=2_000_000_000_000,MIN=60_000,DAY=1440*MIN;
const scope={providerId:'synthetic-provider',accountRef:'synthetic-account',bucketId:'shared',modelId:'model-a'};
const policy:IncludedQuotaPolicy={enabled:true,scope,completeWindowSetVerified:true,weeklyTargetPercent:95,initialBurstPercent:10,resetGuardMs:MIN,
 windows:[
  {id:'daily',kind:'daily',durationMins:1440,hardCeilingPercent:90,uncertaintyMarginPercent:2,reviewReservePercent:1},
  {id:'short',kind:'short',durationMins:300,hardCeilingPercent:90,uncertaintyMarginPercent:2,reviewReservePercent:1},
  {id:'weekly',kind:'weekly',durationMins:10080,hardCeilingPercent:95,uncertaintyMarginPercent:2,reviewReservePercent:1}
 ]};
let time=NOW;
const hash=(c:string)=>c.repeat(64);
function config(root:string,overrides:Partial<QuotaLedgerConfig>={}):QuotaLedgerConfig{return {
 privateRoot:root,excludedRoots:[],authorityId:'synthetic-authority',clock:()=>time,
 policies:[policy,{...policy,scope:{...scope,modelId:'model-b'}}],
 verifyObservation:()=>true,
 verifyRequest:()=>({ownerAuthorized:true,includedSubscriptionVerified:true,extraSpendDisabledVerified:true,noPaidFallbackVerified:true,scopedIsolatedRunnerVerified:true}),
 verifyTerminal:(_,e)=>e.terminalDigest===hash('c'),verifyCoverage:(_,e)=>e.correlationDigest===hash('d'),...overrides
};}
function request(workId:string,modelId='model-a',observed=NOW):ReservationRequest{
 const s={...scope,modelId},windows=policy.windows.map(w=>({
  id:w.id,durationMins:w.durationMins,usedPercent:w.id==='weekly'?82:80,
  resetAtMs:NOW+(w.id==='weekly'?30: w.id==='daily'?120:60)*MIN,resetSource:'provider-reported' as const
 }));
 return {workAvailable:true,planDigest:hash('a'),observation:{scope:s,observedAtMs:observed,source:'official-cli',entitlementVerified:true,available:true,windows},
 estimate:{scope:s,workId,boundedWorkClass:'bounded-test',source:'conservative-measured-upper-bound',measuredAtMs:NOW-DAY,maxRuntimeMs:5*MIN,
  windows:windows.map(w=>({id:w.id,sampleCount:3,maxObservedPercent:1,upperBoundPercent:4}))}};
}
function withRoot(fn:(root:string,ledger:IncludedQuotaLedger)=>void){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'included-ledger-'));time=NOW;
 try{const ledger=new IncludedQuotaLedger(config(root));ledger.initialize();fn(root,ledger);}finally{fs.rmSync(root,{recursive:true,force:true});}
}
function hold(l:IncludedQuotaLedger,r:ReservationRequest){const h=l.reserve(r);assert.equal(h.decision,'held');assert.equal(h.dispatchable,false);assert.ok(h.reservationId);return h.reservationId;}
function block(l:IncludedQuotaLedger,r:ReservationRequest){const x=l.reserve(r);assert.equal(x.decision,'blocked');assert.equal(x.dispatchable,false);}
function inspect(root:string){return JSON.parse(fs.readFileSync(path.join(root,'ledger.json'),'utf8')).payload;}
async function child(root:string,modelId:string,workId:string):Promise<string>{
 return new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[__filename,'--child',root,modelId,workId],{stdio:['ignore','pipe','pipe']});
  let output='',error='';p.stdout.on('data',d=>output+=d);p.stderr.on('data',d=>error+=d);
  p.on('error',reject);p.on('close',code=>code===0?resolve(output.trim()):reject(Error(error||String(code))));
 });
}
async function run(){
 if(process.argv[2]==='--crash-lock'){
  fs.mkdirSync(path.join(process.argv[3],'.ledger-lock'),{mode:0o700});process.exit(17);
 }
 if(process.argv[2]==='--child'){
  const l=new IncludedQuotaLedger(config(process.argv[3]));
  process.stdout.write(l.reserve(request(process.argv[5],process.argv[4])).decision);return;
 }
 withRoot((root,l)=>{
  assert.throws(()=>l.initialize());
  const a=request('work-1'),rid=hold(l,a);
  assert.equal(l.reserve(a).decision,'duplicate');
  block(l,{...a,planDigest:hash('b')});
  block(l,request('work-2','model-b')); // short/day aggregate 80+4+4+3 >90
  assert.equal(inspect(root).entries.length,1);
  assert.equal(inspect(root).entries[0].windows.length,3);
  const reopened=new IncludedQuotaLedger(config(root));time+=100;
  assert.equal(reopened.claim(rid,hash('a')).reason,'synthetic-claim-only');
  assert.equal(reopened.claim(rid,hash('a')).decision,'blocked');
  assert.equal(reopened.cancelUnclaimed(rid,hash('a')).decision,'blocked');
  assert.equal(reopened.markAmbiguous(rid,hash('a')).state,'ambiguous');
  time=NOW+10*MIN;block(reopened,request('work-3','model-b',time));
  const term={reservationId:rid,planDigest:hash('a'),terminalAtMs:time,terminalDigest:hash('b')};
  assert.equal(reopened.terminal(term).decision,'blocked');
  term.terminalDigest=hash('c');assert.equal(reopened.terminal(term).state,'terminal');
  time+=100;
  const coverage={terminal:term,observation:request('future','model-a',time).observation,correlationDigest:hash('e')};
  assert.equal(reopened.reconcile(coverage).decision,'blocked');block(reopened,request('work-4','model-b',time));
  coverage.correlationDigest=hash('d');
  assert.equal(reopened.reconcile(coverage).state,'reconciled');
  assert.equal(reopened.reserve(a).decision,'duplicate'); // original work never replayed
  assert.equal(reopened.claim(rid,hash('a')).decision,'blocked');
  hold(reopened,request('work-5','model-b',time));
 });
 withRoot((root,l)=>{
  const a=request('work-1'),rid=hold(l,a);
  time=NOW+10*MIN;
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
  block(l,request('work-2','model-b',time)); // hold persists after expiry
  assert.equal(l.cancelUnclaimed(rid,hash('a')).state,'cancelled');
  hold(l,request('work-3','model-b',time));
  assert.equal(inspect(root).entries.length,2);
 });
 withRoot((root,l)=>{
  const a=request('work-1'); a.observation.windows[0].usedPercent=83.0000001;
  block(l,a); // integer rounding boundary plus 4+3 >90
  assert.equal(inspect(root).entries.length,0);
  const b=request('work-2'); b.observation.windows[0].usedPercent=83.0000001;
  b.estimate.windows[0].upperBoundPercent=3.9999998;
  block(l,b); // float would fit but ceil conservative => block
  assert.equal(inspect(root).entries.length,0);
 });
 withRoot((root,l)=>{
  const a=request('a'),rid=hold(l,a);time=NOW+MIN;
  const drift=request('b','model-b',time);drift.observation.windows[0].resetAtMs+=MIN;
  block(l,drift);
  const regres=request('c','model-b',time);regres.observation.windows[0].usedPercent=79;
  block(l,regres);
  assert.equal(l.cancelUnclaimed(rid,hash('a')).state,'cancelled');
  block(l,drift); // even with no hold a sliding future reset cannot change
  time=NOW+121*MIN;
  const rolled=request('d','model-b',time);
  for(const w of rolled.observation.windows){w.resetAtMs=time+(w.id==='weekly'?30:60)*MIN;w.usedPercent=10;}
  hold(l,rolled);
  assert.equal(inspect(root).entries.length,2);
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('a'));assert.equal(l.claim(rid,hash('a')).state,'claimed');
  time=NOW+121*MIN;
  const rolled=request('b','model-b',time);
  for(const w of rolled.observation.windows){w.resetAtMs=time+(w.id==='weekly'?30:60)*MIN;w.usedPercent=10;}
  block(l,rolled); // no assumption in-flight turn stopped at reset
 });
 withRoot((root,l)=>{
  const a=request('a');a.observation.observedAtMs=NOW-2*MIN;block(l,a);
  const bad=request('b');bad.estimate.windows=bad.estimate.windows.slice(0,-1);block(l,bad);
  block(new IncludedQuotaLedger(config(root,{verifyRequest:()=>undefined})),request('c'));
  assert.throws(()=>new IncludedQuotaLedger(config(root,{policies:[policy,{...policy,scope:{...scope,modelId:'model-b'},weeklyTargetPercent:92}]})));
  const f=path.join(root,'ledger.json'),original=fs.readFileSync(f);
  fs.writeFileSync(f,'{}');block(l,request('d'));fs.writeFileSync(f,original);
  fs.mkdirSync(path.join(root,'.ledger-lock'));block(l,request('e'));assert.ok(fs.existsSync(path.join(root,'.ledger-lock')));
  fs.rmdirSync(path.join(root,'.ledger-lock')); // fixture-only remediation
  const orphan=path.join(root,'.tmp-synthetic-orphan');fs.writeFileSync(orphan,'uncertain',{mode:0o600});
  block(l,request('orphan'));assert.ok(fs.existsSync(orphan));fs.unlinkSync(orphan);
  fs.unlinkSync(f);block(l,request('f'));assert.throws(()=>l.initialize()); // no recreation on missing ledger
 });
 // A fresh quota observation must persist even when its work estimate is rejected.
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const rejected=request('too-long','model-b',time);
  rejected.observation.windows[0].usedPercent=99;rejected.observation.windows[1].usedPercent=100;
  rejected.estimate.maxRuntimeMs=60*MIN;
  block(l,rejected);
  const seen=inspect(root).seen[0];assert.equal(seen.observedAtMs,time);assert.equal(seen.windows[0].usedPercent,99);
  const reopened=new IncludedQuotaLedger(config(root));
  assert.equal(reopened.claim(rid,hash('a')).decision,'blocked');
  assert.equal(inspect(root).entries.length,1);
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const fresh=request('unauthorized-work','model-b',time);fresh.observation.windows[0].usedPercent=98;
  block(new IncludedQuotaLedger(config(root,{verifyRequest:()=>undefined})),fresh);
  assert.equal(inspect(root).seen[0].windows[0].usedPercent,98);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const malformed=request('invalid-estimate','model-b',time);malformed.observation.windows[1].usedPercent=99;
  malformed.estimate.windows=[];
  block(l,malformed);assert.equal(inspect(root).seen[0].observedAtMs,time);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
 });
 withRoot((root,l)=>{
  const first=request('first');const rid=hold(l,first);time=NOW+100;
  const observation=request('bad-correlation','model-b',time).observation;observation.windows[1].usedPercent=99;
  const coverage={terminal:{reservationId:rid,planDigest:hash('a'),terminalAtMs:time-1,terminalDigest:hash('c')},observation,correlationDigest:hash('e')};
  assert.equal(l.reconcile(coverage).decision,'blocked');
  assert.equal(inspect(root).seen[0].windows[1].usedPercent,99);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const fresh=request('not-authenticated','model-b',time);fresh.observation.windows[0].usedPercent=99;
  block(new IncludedQuotaLedger(config(root,{verifyObservation:()=>false})),fresh);
  assert.equal(inspect(root).seen[0].observedAtMs,NOW);
  assert.equal(l.claim(rid,hash('a')).state,'claimed'); // do not accept forged quota
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const drift=request('trusted-drift','model-b',time);drift.observation.windows[0].resetAtMs+=MIN;
  block(l,drift);assert.equal(inspect(root).seen[0].fenceAtMs,time);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
  block(l,request('same-time-valid','model-b',time)); // requires strictly newer than fence
  time+=100;
  const later=request('later-valid','model-b',time);
  block(l,later);assert.equal(inspect(root).seen[0].fenceAtMs,undefined);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked'); // old claim never re-enabled
 });
 withRoot((root,l)=>{
  const rid=hold(l,request('first'));time=NOW+100;
  const bad=request('new-observation-no-work','model-b',time);bad.workAvailable=false;bad.observation.windows[0].usedPercent=99;
  assert.equal(l.reserve(bad).decision,'no-work');
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
 });
 withRoot((root,l)=>{
  const first=request('first');const rid=hold(l,first);time=NOW+100;
  const equalTime=request('same-epoch','model-b',NOW);
  equalTime.observation.source='official-api'; // exact source differs despite equal window values
  block(l,equalTime);assert.equal(inspect(root).seen[0].fenceAtMs,NOW);
  assert.equal(l.reserve(first).decision,'duplicate'); // original A replay cannot clear B contradiction
  assert.equal(inspect(root).seen[0].fenceAtMs,NOW);
  assert.equal(new IncludedQuotaLedger(config(root)).claim(rid,hash('a')).decision,'blocked');
  // Alternate optional field with identical arithmetic is another exact difference.
  const alternate=request('alternate-epoch','model-b',NOW);
  alternate.observation.windows[0].availablePercent=20;
  block(l,alternate);assert.equal(l.claim(rid,hash('a')).decision,'blocked');
  // Strictly newer valid observation may clear the fence, never revive old claim.
  block(l,request('strictly-newer','model-b',time));
  assert.equal(inspect(root).seen[0].fenceAtMs,undefined);
  assert.equal(l.claim(rid,hash('a')).decision,'blocked');
 });
 withRoot((root,l)=>{
  const a=request('first');for(const w of a.observation.windows)w.usedPercent=70;
  const rid=hold(l,a);time=NOW+100;
  const b=request('second','model-b',NOW);for(const w of b.observation.windows)w.usedPercent=70;
  const secondId=hold(l,b); // verified shared model normalization yields identical digest
  assert.equal(inspect(root).seen[0].fenceAtMs,undefined);
  assert.equal(l.claim(rid,hash('a')).state,'claimed');
  assert.equal(l.claim(secondId,hash('a')).state,'claimed');
 });
 withRoot((root,l)=>{
  const unavailable=request('startup-unavailable');
  const malformed={...unavailable,observation:{...unavailable.observation,available:false}} as unknown as ReservationRequest;
  block(l,malformed);
  assert.equal(inspect(root).seen.length,0);assert.equal(inspect(root).unseenFences[0].fenceAtMs,NOW);
  const reopened=new IncludedQuotaLedger(config(root));
  block(reopened,request('startup-older','model-b',NOW-100));
  block(reopened,request('startup-equal','model-a',NOW));
  assert.equal(inspect(root).entries.length,0);
  assert.equal(inspect(root).unseenFences[0].fenceAtMs,NOW);
  time=NOW+100;hold(reopened,request('startup-newer','model-b',time));
  assert.equal(inspect(root).unseenFences.length,0);
 });
 withRoot((root,l)=>{
  const unavailable=request('untrusted-startup');
  const malformed={...unavailable,observation:{...unavailable.observation,available:false}} as unknown as ReservationRequest;
  block(new IncludedQuotaLedger(config(root,{verifyObservation:()=>false})),malformed);
  assert.equal(inspect(root).unseenFences.length,0);
  hold(l,request('valid-startup','model-b',NOW-100));
 });
 withRoot((root,l)=>{
  const a=request('a');hold(l,a);time=NOW-1;block(l,request('b')); // clock rollback
  assert.equal(inspect(root).entries.length,1);
 });
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'included-ledger-race-'));time=NOW;
 try{
  new IncludedQuotaLedger(config(root)).initialize();
  const results=await Promise.all([child(root,'model-a','race-a'),child(root,'model-b','race-b')]);
  assert.equal(results.filter(x=>x==='held').length,1);assert.equal(results.filter(x=>x==='blocked').length,1);
  const s=inspect(root);assert.equal(s.entries.length,1);assert.equal(s.entries[0].windows.length,3);
  await new Promise<void>((resolve,reject)=>{const p=spawn(process.execPath,[__filename,'--crash-lock',root]);p.on('error',reject);p.on('close',code=>code===17?resolve():reject(Error(String(code))));});
  block(new IncludedQuotaLedger(config(root)),request('after-crash','model-b'));
  assert.ok(fs.existsSync(path.join(root,'.ledger-lock'))); // no PID/timeout auto steal
  fs.rmdirSync(path.join(root,'.ledger-lock')); // fixture-only remediation
  block(new IncludedQuotaLedger(config(root)),request('after-race','model-b'));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
 console.log('Included quota ledger: shared-model process race, atomic windows, immutable evidence, terminal/correlation holds, expiry/reset/rollback and protected store fail-closed passed (synthetic only).');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
