import test from 'node:test';
import assert from 'node:assert/strict';
import {recommendBudget as evaluate} from './budget-advisory.mjs';
const now=Date.UTC(2027,0,1,12), hour=3600000;
function pair(lane='devin-pro-local') {
 const free=lane==='devin-pro-local', max=lane==='devin-max-cloud';
 const model=free?{id:'swe-2.1',variant:'standard',effort:'medium'}:{id:'example-model',variant:'standard',effort:'medium'};
 const accountRef=lane+'-fixture';
 const windows=(free?['daily','weekly']:max?['weekly']:['5h','weekly']).map(period=>({
   scope:'provider',period,modelKey:null,unit:'percent',total:100,used:0,available:100,
   resetAt:now+(period==='weekly'?48:period==='daily'?12:3)*hour,reserved:0,estimated:5,
 }));
 return [{lane,model,accountRef,suitable:true},{
   lane,model:{...model},accountRef,source:'official-live',sourceId:'official-fixture',coverageSourceId:'official-fixture',status:'live',observedAt:now-1000,
   coverage:'provider-only',coverageVerified:true,windows,policy:{
    model:{...model},accountRef,quotaObservedAt:now-1000,checkedAt:now-1000,expiresAt:now+30000,
    noExtraMoney:true,paidFallbackDisabled:true,refillDisabled:true,included:true,
    sourceId:'official-fixture',plan:free?'pro':max?'max':'example',surface:free?'local':max?'cloud':'local',pricing:free?'free':'included',
   }
 }];
}
function input(...pairs) {return {nowMs:now,workClass:'routine',priorAttempt:'none',options:pairs.map(x=>x[0]),evidence:pairs.map(x=>x[1])};}
function pause(i, reason='no-eligible-provider'){const result=recommendBudget(i);assert.equal(result.kind,'paused');assert.equal(result.reason,reason);assert.equal(result.advisoryOnly,true);}
// Independent fixture policy, never derived from mutable options/evidence.
function contract(lane) {
 const [o,r]=pair(lane);
 return {lane,accountRef:o.accountRef,model:o.model,plan:r.policy.plan,surface:r.policy.surface,
 sourceId:'official-fixture',providerPeriods:r.windows.map(w=>w.period),modelPeriods:[]};
}
const contracts=['codex','claude','antigravity','devin-pro-local','devin-max-cloud'].map(contract);
const recommendBudget=(i,c=contracts)=>evaluate(JSON.stringify(i),JSON.stringify(c));
function setUsed(w,used){w.used=used;w.available=100-used;}
test('routine prefers exact standard free SWE only',()=>{let x=input(pair('codex'),pair());const r=recommendBudget(x);assert.equal(r.candidate.lane,'devin-pro-local');assert.equal(r.advisoryOnly,true);});
test('ultra or cloud or unknown price fails',()=>{for(const f of [
 ([o,r])=>{o.model.variant=r.model.variant=r.policy.model.variant='ultra';},
 ([o,r])=>{r.policy.surface='cloud';},([o,r])=>{r.policy.pricing=null;}]){let p=pair();f(p);pause(input(p));}});
test('daily or model-specific exhaustion overrides weekly',()=>{let p=pair();setUsed(p[1].windows[0],100);pause(input(p));p=pair();p[1].coverage='provider-and-model';p[1].windows.push({...p[1].windows[0],scope:'model',modelKey:'swe-2.1/standard/medium',used:100,available:0});pause(input(p));});
test('Max Cloud independently included and never marked free',()=>{let p=pair('devin-max-cloud');let r=recommendBudget(input(p));assert.equal(r.candidate.free,false);p[1].policy.pricing='free';pause(input(p));});
test('stale Max cannot borrow Pro counters',()=>{let max=pair('devin-max-cloud');max[1].observedAt=now-120001;let pro=pair();pro[0].suitable=false;pause(input(max,pro));});
test('reset must be fresh positive and new snapshot',()=>{let p=pair();p[1].windows[0].resetAt=now;pause(input(p));p=pair();p[1].windows[0].resetAt=null;pause(input(p));assert.equal(recommendBudget(input(pair())).kind,'candidate');});
test('spend flags strict and bound',()=>{for(const [k,v] of [['noExtraMoney',false],['paidFallbackDisabled',null],['refillDisabled','true'],['included',1],['quotaObservedAt',now-2000]]){let p=pair();p[1].policy[k]=v;pause(input(p));}});
test('reservation plus estimated cannot exceed weekly ceiling',()=>{let p=pair('devin-max-cloud');let w=p[1].windows[0];setUsed(w,84);w.resetAt=now+1000;w.reserved=8;w.estimated=5;pause(input(p));});
test('no providers or unknown evidence pauses without job fields',()=>{let i=input();pause(i);assert.deepEqual(Object.keys(recommendBudget(i)).sort(),['advisoryOnly','assessments','kind','reason']);});
test('ineligible first lane only recommends next eligible lane',()=>{let p=pair('codex');setUsed(p[1].windows[0],100);assert.equal(recommendBudget(input(p,pair('claude'))).candidate.lane,'claude');});
test('active, ambiguous or applied prior attempt never reroutes',()=>{for(const priorAttempt of ['in-flight','unknown','applied',null])pause({...input(pair()),priorAttempt},'prior-attempt-unresolved');});
test('pure deterministic, caller-owned inputs unchanged',()=>{let i=input(pair('codex'),pair());let before=structuredClone(i);assert.deepEqual(recommendBudget(i),recommendBudget(i));assert.deepEqual(i,before);});
test('duplicate lanes, account, windows and ambiguous scope deny',()=>{pause(input(pair(),pair()),'ambiguous-options');let a=pair('codex'),b=pair('claude');b[0].accountRef=a[0].accountRef;pause(input(a,b),'ambiguous-account');a=pair();a[1].windows.push({...a[1].windows[0]});pause(input(a));a=pair();a[1].coverage='provider-and-model';pause(input(a));});
test('lower measured usage never clears reservation debt',()=>{let p=pair();let w=p[1].windows[0];w.reserved=87;w.estimated=5;pause(input(p));});
test('freshness boundaries and future/invalid evidence',()=>{let p=pair();p[1].observedAt=now-120000;p[1].policy.quotaObservedAt=p[1].observedAt;assert.equal(recommendBudget(input(p)).kind,'candidate');for(const at of [now-120001,now+1,NaN]){p=pair();p[1].observedAt=at;p[1].policy.quotaObservedAt=at;pause(input(p));}p=pair();p[1].policy.checkedAt=now-60001;pause(input(p));});
test('zero estimate and inconsistent percent refused',()=>{let p=pair();p[1].windows[0].estimated=0;pause(input(p));p=pair();p[1].windows[0].available=99;pause(input(p));});
test('complex suitability outranks free preference',()=>{let p=pair();p[0].suitable=false;let i=input(p,pair('claude'));i.workClass='complex';assert.equal(recommendBudget(i).candidate.lane,'claude');});

test('malformed lane and pre-observation policy evidence are denied',()=>{let p=pair();p[0].lane=['devin-pro-local'];pause(input(p),'ambiguous-options');p=pair();p[1].lane=['devin-pro-local'];pause(input(p),'ambiguous-evidence');p=pair();p[1].policy.checkedAt=now-2000;pause(input(p));});


test('model coverage must match every independent expected period',()=>{
 let p=pair();let c=contract('devin-pro-local');c.modelPeriods=['daily','weekly'];
 p[1].coverage='provider-and-model';
 const key='swe-2.1/standard/medium';p[1].windows.push({...p[1].windows[0],scope:'model',modelKey:key});
 let r=recommendBudget(input(p),[c]);assert.equal(r.kind,'paused');
 p[1].windows.push({...p[1].windows[1],scope:'model',modelKey:key});assert.equal(recommendBudget(input(p),[c]).kind,'candidate');
 p[1].windows[2].used=100;p[1].windows[2].available=0;assert.equal(recommendBudget(input(p),[c]).kind,'paused');
});
test('provider periods must exactly match approved contract and source',()=>{
 let p=pair('devin-max-cloud'), c=contract('devin-max-cloud');c.providerPeriods=['weekly','daily'];
 assert.equal(recommendBudget(input(p),[c]).kind,'paused');
 p=pair();p[1].sourceId='another-source';pause(input(p));
 p=pair();p[1].coverageSourceId='another-source';pause(input(p));
 p=pair();p[1].policy.sourceId='another-source';pause(input(p));
});
test('JSON boundary rejects objects, accessors, duplicate keys and unknown fields',()=>{
 let touched=false;const malicious={get nowMs(){touched=true;throw Error('must not inspect');}};
 const conf=JSON.stringify(contracts);assert.equal(evaluate(malicious,conf).kind,'paused');assert.equal(touched,false);
 assert.equal(evaluate(new Proxy({}, {get(){touched=true;throw Error('never');}}),conf).kind,'paused');assert.equal(touched,false);
 let payload=JSON.stringify(input(pair()));assert.equal(evaluate(payload.replace('"workClass":"routine"','"workClass":"complex","workClass":"routine"'),conf).kind,'paused');
 assert.equal(evaluate(payload+' ',conf).kind,'paused');assert.equal(evaluate(payload,contracts).kind,'paused');
 let p=pair();p[1].policy.error='contradiction';pause(input(p));
});
test('non-Devin model, plan, surface must match independent allowlist',()=>{
 let p=pair('claude');p[0].model.id=p[1].model.id=p[1].policy.model.id='unrecognized-model';pause(input(p));
 p=pair('codex');p[1].policy.plan='unrecognized-plan';pause(input(p));p=pair('antigravity');p[1].policy.surface='cloud';pause(input(p));
 p=pair('claude');let c=contract('claude');c.accountRef='other-account';assert.equal(recommendBudget(input(p),[c]).kind,'paused');
});
