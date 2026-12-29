import assert from 'node:assert/strict';
import { planIncludedQuotaPacing } from '../src/orchestrator/policy/includedQuotaPacing';

const NOW=2_000_000_000_000,MIN=60_000,DAY=1440*MIN,WEEK=7*DAY;
const scope={providerId:'fixture-provider',accountRef:'fixture-account',
  modelId:'fixture-included',bucketId:'fixture-bucket'};
const resetBy={weekly:NOW+DAY,daily:NOW+8*60*MIN,short:NOW+2*60*MIN};
function fixture(){
  const windows=[
    {id:'weekly',kind:'weekly',durationMins:10080,hardCeilingPercent:95,uncertaintyMarginPercent:2,reviewReservePercent:1},
    {id:'daily',kind:'daily',durationMins:1440,hardCeilingPercent:90,uncertaintyMarginPercent:2,reviewReservePercent:1},
    {id:'short',kind:'short',durationMins:300,hardCeilingPercent:90,uncertaintyMarginPercent:2,reviewReservePercent:1},
  ];
  const observation=windows.map(w=>({id:w.id,durationMins:w.durationMins,
    usedPercent:w.id==='weekly'?70:40,resetSource:'provider-reported',
    resetAtMs:resetBy[w.id as keyof typeof resetBy]}));
  return {
    nowMs:NOW,workAvailable:true,workId:'bounded-job',boundedWorkClass:'small-verified-regression',
    policy:{enabled:true,scope:{...scope},completeWindowSetVerified:true,
      weeklyTargetPercent:92,initialBurstPercent:10,resetGuardMs:MIN,windows},
    observation:{scope:{...scope},observedAtMs:NOW,source:'official-cli',entitlementVerified:true,
      available:true,windows:observation},
    estimate:{scope:{...scope},workId:'bounded-job',boundedWorkClass:'small-verified-regression',
      source:'conservative-measured-upper-bound',measuredAtMs:NOW-DAY,maxRuntimeMs:5*MIN,
      windows:windows.map(w=>({id:w.id,sampleCount:3,maxObservedPercent:1,upperBoundPercent:2}))},
    reservation:{scope:{...scope},workId:'bounded-job',boundedWorkClass:'small-verified-regression',
      reservationId:'fixture-reservation',observedAtMs:NOW,expiresAtMs:NOW+6*MIN,
      quotaObservedAtMs:NOW,estimateMeasuredAtMs:NOW-DAY,maxRuntimeMs:5*MIN,
      atomicLeaseSnapshotVerified:true,terminalHoldAndRenewVerified:true,
      windows:observation.map(w=>({id:w.id,resetAtMs:w.resetAtMs,otherHeldPercent:1,leasedRequestedPercent:2}))},
    proof:{ownerAuthorized:true,includedSubscriptionVerified:true,extraSpendDisabledVerified:true,
      noPaidFallbackVerified:true,scopedIsolatedRunnerVerified:true},
  };
}
type F=ReturnType<typeof fixture>;
function reset(f:F,key:string,value:number){
  f.observation.windows.find(w=>w.id===key)!.resetAtMs=value;
  f.reservation.windows.find(w=>w.id===key)!.resetAtMs=value;
}
function block(f:unknown,reason='invalid-or-unverified-evidence'){
  const r=planIncludedQuotaPacing(f);
  assert.equal(r.decision,'blocked');assert.equal(r.reason,reason);
  assert.equal(r.dispatchable,false);assert.equal(r.hardEligibleForPlanning,false);
}
const normal=fixture(),before=JSON.stringify(normal);
const p=planIncludedQuotaPacing(normal);
assert.equal(p.decision,'candidate');assert.equal(p.dispatchable,false);
assert.equal(p.hardEligibleForPlanning,true);
assert.deepEqual(p,planIncludedQuotaPacing(normal),'Exact replay is deterministic');
assert.equal(JSON.stringify(normal),before,'Pure planner does not mutate or spend reservations');
assert.equal(p.windows.find(w=>w.kind==='weekly')?.projectedCommittedPercent,73);
assert.ok(p.windows.find(w=>w.kind==='weekly')!.pacedCeilingPercent!>80);

const early=fixture();reset(early,'weekly',NOW+WEEK-MIN);
early.observation.windows[0].usedPercent=20;
const pace=planIncludedQuotaPacing(early);
assert.equal(pace.decision,'defer-for-pace');
assert.equal(pace.hardEligibleForPlanning,true,'Weekly pacing is soft, not hard denial');
assert.equal(pace.dispatchable,false);
assert.ok(pace.windows[0].pacedCeilingPercent!<11);
const late=fixture();reset(late,'weekly',NOW+10*MIN);
late.observation.windows[0].usedPercent=89;late.reservation.windows[0].otherHeldPercent=0;
assert.equal(planIncludedQuotaPacing(late).decision,'candidate');
assert.ok(planIncludedQuotaPacing(late).windows[0].pacedCeilingPercent!>91);

const noWork=fixture();noWork.workAvailable=false;
assert.deepEqual(planIncludedQuotaPacing(noWork),{decision:'no-work',dispatchable:false,
  hardEligibleForPlanning:false,reason:'no-eligible-work',windows:[]});
assert.equal(planIncludedQuotaPacing({workAvailable:false}).decision,'no-work');

for(const k of ['daily','short']){
  const f=fixture();f.observation.windows.find(w=>w.id===k)!.usedPercent=89;
  block(f,'hard-ceiling-exceeded');
}
const nearCap=fixture();nearCap.observation.windows[0].usedPercent=89;
assert.equal(planIncludedQuotaPacing(nearCap).windows[0].hardHeadroomPercent,0);
assert.equal(planIncludedQuotaPacing(nearCap).hardEligibleForPlanning,true);
nearCap.observation.windows[0].usedPercent=89.01;
block(nearCap,'hard-ceiling-exceeded');
const otherLease=fixture();otherLease.observation.windows[0].usedPercent=86;
otherLease.reservation.windows[0].otherHeldPercent=5;
block(otherLease,'hard-ceiling-exceeded');
// Enumerate the full observed percent scale: arithmetic never permits a
// candidate whose projected commitment plus independently held margins > 95.
// This proves the plan bound only, not a provider-enforced execution cap.
for(let used=0;used<=100;used++){
  const f=fixture();f.observation.windows[0].usedPercent=used;
  const r=planIncludedQuotaPacing(f);
  if(r.hardEligibleForPlanning){
    assert.ok(r.windows.every(w=>w.projectedCommittedPercent+w.reservedHeadroomPercent<=w.hardCeilingPercent));
    assert.ok(used+1+2+2+1<=95);
  }else assert.ok(used>89);
  assert.equal(r.dispatchable,false);
}

const close=fixture();reset(close,'short',NOW+6*MIN);
block(close,'reset-too-close');
const expired=fixture();reset(expired,'short',NOW);block(expired);
const rollover=fixture();rollover.observation.windows[2].resetAtMs=NOW+3*60*MIN;
block(rollover,'invalid-or-unverified-evidence');
rollover.reservation.windows[2].resetAtMs=rollover.observation.windows[2].resetAtMs;
assert.equal(planIncludedQuotaPacing(rollover).decision,'candidate');
const earlier=fixture();earlier.policy.windows[1].hardCeilingPercent=95;
earlier.observation.windows[1].usedPercent=94;
block(earlier,'hard-ceiling-exceeded');

for(const mutate of [
  (f:F)=>{f.nowMs=NaN},
  (f:F)=>{f.observation.observedAtMs=NOW-MIN-1},
  (f:F)=>{f.observation.observedAtMs=NOW+1},
  (f:F)=>{f.observation.source='manual'},
  (f:F)=>{f.observation.available=false},
  (f:F)=>{f.observation.entitlementVerified=false},
  (f:F)=>{f.observation.windows[0].resetSource='estimated'},
  (f:F)=>{f.observation.windows[0].resetAtMs=NOW+WEEK+MIN},
  (f:F)=>{f.observation.windows[0].usedPercent=NaN},
  (f:F)=>{(f.observation.windows[0] as unknown as {availablePercent:number}).availablePercent=90},
  (f:F)=>{f.observation.windows.pop()},
  (f:F)=>{f.observation.windows.push({...f.observation.windows[0]})},
  (f:F)=>{f.estimate.windows.pop()},
  (f:F)=>{f.reservation.windows.pop()},
  (f:F)=>{f.policy.completeWindowSetVerified=false},
  (f:F)=>{f.policy.windows[0].hardCeilingPercent=96},
  (f:F)=>{f.policy.weeklyTargetPercent=96},
  (f:F)=>{f.policy.windows[0].uncertaintyMarginPercent=0},
  (f:F)=>{f.policy.windows[0].reviewReservePercent=-1},
  (f:F)=>{f.policy.windows[0].kind='short'},
  (f:F)=>{f.observation.scope.accountRef='other-account'},
  (f:F)=>{f.estimate.scope.bucketId='other-bucket'},
  (f:F)=>{f.reservation.scope.modelId='other-model'},
  (f:F)=>{f.reservation.workId='other-job'},
  (f:F)=>{f.reservation.boundedWorkClass='other-work-class'},
  (f:F)=>{f.reservation.quotaObservedAtMs=NOW-1},
  (f:F)=>{f.reservation.estimateMeasuredAtMs=NOW},
  (f:F)=>{f.reservation.maxRuntimeMs=10*MIN},
  (f:F)=>{f.reservation.atomicLeaseSnapshotVerified=false},
  (f:F)=>{f.reservation.terminalHoldAndRenewVerified=false},
  (f:F)=>{f.reservation.expiresAtMs=NOW+6*MIN-1},
  (f:F)=>{f.reservation.windows[0].otherHeldPercent=NaN},
  (f:F)=>{f.reservation.windows[0].leasedRequestedPercent=1},
  (f:F)=>{f.estimate.measuredAtMs=NOW-WEEK-1},
  (f:F)=>{f.estimate.source='guess'},
  (f:F)=>{f.estimate.windows[0].sampleCount=2},
  (f:F)=>{f.estimate.windows[0].maxObservedPercent=3},
  (f:F)=>{f.estimate.windows[0].upperBoundPercent=0},
  (f:F)=>{f.proof.extraSpendDisabledVerified=false},
  (f:F)=>{f.proof.noPaidFallbackVerified=false},
  (f:F)=>{f.proof.includedSubscriptionVerified=false},
  (f:F)=>{f.proof.ownerAuthorized=false},
  (f:F)=>{f.proof.scopedIsolatedRunnerVerified=false},
]){const f=fixture();mutate(f);block(f);}

// A verified weekly-only service need not invent a daily quota. A missing
// actual daily/short window, when explicitly required by policy, fails above.
const weeklyOnly=fixture();
for(const owner of [weeklyOnly.policy,weeklyOnly.observation,weeklyOnly.estimate,weeklyOnly.reservation]){
  owner.windows.splice(1);
}
assert.equal(planIncludedQuotaPacing(weeklyOnly).decision,'candidate');
console.log('PASS advisory included quota pacing: deterministic replay, time-to-reset, independent windows, hard cap, measured lease, unknown/stale denial, no dispatch');
