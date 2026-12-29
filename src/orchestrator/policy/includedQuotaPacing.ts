/**
 * Advisory pacing for included subscription percentages. This is intentionally
 * NOT an executor, an atomic reservation store or an authorization interface.
 * Exact provider/account/model-bucket evidence must come from a separately
 * trusted coordinator. Never adapt display-only/manual capacity into evidence.
 */
import { createHash } from 'node:crypto';

export interface QuotaScope {
  providerId: string; accountRef: string; modelId: string; bucketId: string;
}
export interface IncludedWindowPolicy {
  id: string; kind: 'weekly' | 'daily' | 'short'; durationMins: number;
  hardCeilingPercent: number; uncertaintyMarginPercent: number; reviewReservePercent: number;
}
export interface IncludedQuotaPolicy {
  enabled: true;
  scope: QuotaScope;
  /** A verified entire set of applicable windows, not a guessed subset. */
  completeWindowSetVerified: true;
  weeklyTargetPercent: number;
  initialBurstPercent: number;
  resetGuardMs: number;
  windows: readonly IncludedWindowPolicy[];
}
export interface IncludedQuotaObservation {
  scope: QuotaScope; observedAtMs: number;
  source: 'official-cli' | 'official-api' | 'verified-account-ui';
  entitlementVerified: true; available: true;
  windows: readonly {
    id: string; durationMins: number; usedPercent: number;
    /** Optional corroborating provider field, not required if only used is exposed. */
    availablePercent?: number;
    resetAtMs: number; resetSource: 'provider-reported';
  }[];
}
export interface MeasuredWorkEstimate {
  scope: QuotaScope; workId: string; boundedWorkClass: string;
  source: 'conservative-measured-upper-bound';
  measuredAtMs: number; maxRuntimeMs: number;
  windows: readonly {
    id: string; sampleCount: number; maxObservedPercent: number; upperBoundPercent: number;
  }[];
}
export interface ReservationObservation {
  scope: QuotaScope; workId: string; boundedWorkClass: string; reservationId: string;
  observedAtMs: number; expiresAtMs: number;
  quotaObservedAtMs: number; estimateMeasuredAtMs: number; maxRuntimeMs: number;
  /** Digest of canonical consumed evidence, not an authentication signature. */
  quotaEvidenceDigest: string; estimateEvidenceDigest: string;
  /** Attested externally. This pure function cannot create or lock a lease. */
  atomicLeaseSnapshotVerified: true;
  terminalHoldAndRenewVerified: true;
  windows: readonly {
    id: string; resetAtMs: number;
    otherHeldPercent: number; leasedRequestedPercent: number;
  }[];
}
export interface IncludedQuotaPacingInput {
  nowMs: number; workAvailable: boolean;
  workId: string; boundedWorkClass: string;
  policy: IncludedQuotaPolicy;
  observation: IncludedQuotaObservation;
  estimate: MeasuredWorkEstimate;
  reservation: ReservationObservation;
  proof: {
    ownerAuthorized: true; includedSubscriptionVerified: true;
    extraSpendDisabledVerified: true; noPaidFallbackVerified: true;
    scopedIsolatedRunnerVerified: true;
  };
}
export interface WindowPacing {
  id: string; kind: IncludedWindowPolicy['kind']; resetAtMs: number;
  usedPercent: number; projectedCommittedPercent: number;
  reservedHeadroomPercent: number; hardCeilingPercent: number;
  hardHeadroomPercent: number;
  pacedCeilingPercent?: number;
}
export interface IncludedQuotaPacingPlan {
  decision: 'candidate' | 'defer-for-pace' | 'blocked' | 'no-work';
  /** Positive only for conservative arithmetic; still NOT dispatch authorization. */
  hardEligibleForPlanning: boolean;
  dispatchable: false;
  reason: 'no-eligible-work' | 'invalid-or-unverified-evidence' | 'reset-too-close' |
    'hard-ceiling-exceeded' | 'weekly-pace-ahead' | 'within-observed-bounds';
  windows: readonly WindowPacing[];
}
type Dict = Record<string, unknown>;
const MINUTE = 60_000, WEEK = 10080, DAY = 1440;
const FRESH_MS = 60_000, MAX_ESTIMATE_AGE_MS = 7 * DAY * MINUTE;
const MAX_RUNTIME_MS = 60 * MINUTE;
function obj(x: unknown): Dict {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('Invalid object');
  return x as Dict;
}
function list(x: unknown): unknown[] {
  if (!Array.isArray(x) || !x.length || x.length > 10) throw Error('Invalid window set');
  return x;
}
function id(x: unknown): string {
  if (typeof x !== 'string' || !/^[a-zA-Z0-9._:-]{1,160}$/.test(x)) throw Error('Invalid opaque identifier');
  return x;
}
function num(x: unknown, min: number, max: number): number {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) throw Error('Invalid amount');
  return x;
}
function whole(x: unknown,min:number,max:number): number {
  const n=num(x,min,max); if (!Number.isSafeInteger(n)) throw Error('Invalid integer'); return n;
}
function instant(x: unknown): number { return whole(x,1,Number.MAX_SAFE_INTEGER); }
function age(x:unknown,now:number,maxAge:number):number {
  const at=instant(x); if (at>now || now-at>maxAge) throw Error('Stale or future evidence'); return at;
}
function truth(x:unknown):void { if (x!==true) throw Error('Unverified evidence'); }
function scope(x:unknown):QuotaScope {
  const o=obj(x); return {
    providerId:id(o.providerId),accountRef:id(o.accountRef),
    modelId:id(o.modelId),bucketId:id(o.bucketId),
  };
}
function exactScope(x:unknown,expected:QuotaScope):void {
  const actual=scope(x);
  if (actual.providerId!==expected.providerId || actual.accountRef!==expected.accountRef ||
      actual.modelId!==expected.modelId || actual.bucketId!==expected.bucketId) throw Error('Scope mismatch');
}
function indexed(x:unknown):Map<string,Dict> {
  const out=new Map<string,Dict>();
  for (const raw of list(x)) {
    const row=obj(raw),key=id(row.id);
    if(out.has(key))throw Error('Duplicate window');
    out.set(key,row);
  }
  return out;
}
function equalKeys(a:Map<string,Dict>,b:Map<string,Dict>):void {
  if(a.size!==b.size||[...a.keys()].some(k=>!b.has(k)))throw Error('Missing or unexpected applicable window');
}
function hashEvidence(domain:string,projection:unknown):string {
  return createHash('sha256').update(domain).update('\0').update(JSON.stringify(projection)).digest('hex');
}
function sortedRows(raw:unknown):Array<[string,Dict]> {
  return [...indexed(raw)].sort(([a],[b])=>a<b?-1:a>b?1:0);
}
function scopeProjection(raw:unknown):string[] {
  const x=scope(raw);return [x.providerId,x.accountRef,x.modelId,x.bucketId];
}
function verifiedObservationSource(raw:unknown):void {
  if(raw!=='official-api'&&raw!=='official-cli'&&raw!=='verified-account-ui')throw Error('Untrusted observation');
}
/**
 * Hash the exact consumed snapshot fields in canonical window-ID order. This
 * detects changed values against an already held trusted lease; it creates no
 * signature, provenance authority, secret binding or atomic lease.
 */
export function quotaObservationEvidenceDigest(raw:unknown):string {
  const o=obj(raw);truth(o.entitlementVerified);truth(o.available);
  verifiedObservationSource(o.source);
  const rows=sortedRows(o.windows).map(([key,w])=>{
    if(w.resetSource!=='provider-reported')throw Error('Unknown reset/window');
    return [key,whole(w.durationMins,1,WEEK),num(w.usedPercent,0,100),
      w.availablePercent===undefined?null:num(w.availablePercent,0,100),
      instant(w.resetAtMs),w.resetSource];
  });
  return hashEvidence('bear-factory/included-quota-observation/v1',[
    scopeProjection(o.scope),instant(o.observedAtMs),o.source,o.entitlementVerified,o.available,rows]);
}
/** Canonical digest of bounded-work measurement inputs, not an attestation. */
export function measuredWorkEvidenceDigest(raw:unknown):string {
  const e=obj(raw);
  if(e.source!=='conservative-measured-upper-bound')throw Error('Unbound estimate');
  const rows=sortedRows(e.windows).map(([key,w])=>[
    key,whole(w.sampleCount,3,1_000_000),num(w.maxObservedPercent,0.000001,100),
    num(w.upperBoundPercent,0.000001,100)]);
  return hashEvidence('bear-factory/included-work-estimate/v1',[
    scopeProjection(e.scope),id(e.workId),id(e.boundedWorkClass),e.source,
    instant(e.measuredAtMs),whole(e.maxRuntimeMs,1,MAX_RUNTIME_MS),rows]);
}
function result(decision:IncludedQuotaPacingPlan['decision'],reason:IncludedQuotaPacingPlan['reason'],
  windows:readonly WindowPacing[]=[]):IncludedQuotaPacingPlan {
  return {decision,reason,hardEligibleForPlanning:decision==='candidate'||decision==='defer-for-pace',
    dispatchable:false,windows};
}

/** Uses only supplied time and evidence; replaying identical input is deterministic.
 * The weekly pace is a soft recommendation, never a reason to burn quota without
 * eligible work. Even positive arithmetic cannot guarantee an opaque in-flight
 * provider turn stays beneath an upper-bound estimate. Actual execution requires
 * fresh independent proof, atomically held reservations and terminal reconciliation.
 */
export function planIncludedQuotaPacing(input: unknown): IncludedQuotaPacingPlan {
  try {
    const q=obj(input);
    if(q.workAvailable===false)return result('no-work','no-eligible-work');
    truth(q.workAvailable);
    const now=instant(q.nowMs),workId=id(q.workId),workClass=id(q.boundedWorkClass);
    const p=obj(q.policy); truth(p.enabled); truth(p.completeWindowSetVerified);
    const expected=scope(p.scope);
    const target=num(p.weeklyTargetPercent,90,95),burst=num(p.initialBurstPercent,0,15);
    const guard=whole(p.resetGuardMs,MINUTE,5*MINUTE);
    const proof=obj(q.proof);
    for(const k of ['ownerAuthorized','includedSubscriptionVerified','extraSpendDisabledVerified',
      'noPaidFallbackVerified','scopedIsolatedRunnerVerified'])truth(proof[k]);
    const o=obj(q.observation); exactScope(o.scope,expected);
    const observed=age(o.observedAtMs,now,FRESH_MS);
    truth(o.entitlementVerified);truth(o.available);
    verifiedObservationSource(o.source);
    const e=obj(q.estimate);exactScope(e.scope,expected);
    if(e.workId!==workId||e.boundedWorkClass!==workClass||e.source!=='conservative-measured-upper-bound')throw Error('Unbound estimate');
    const measured=age(e.measuredAtMs,now,MAX_ESTIMATE_AGE_MS);
    const runtime=whole(e.maxRuntimeMs,1,MAX_RUNTIME_MS);
    if(!Number.isSafeInteger(now+runtime+guard))throw Error('Clock overflow');
    const horizon=now+runtime+guard;
    const lease=obj(q.reservation);exactScope(lease.scope,expected);id(lease.reservationId);
    const leaseObserved=age(lease.observedAtMs,now,FRESH_MS);
    if(lease.workId!==workId||lease.boundedWorkClass!==workClass||lease.quotaObservedAtMs!==observed||
        lease.estimateMeasuredAtMs!==measured||lease.maxRuntimeMs!==runtime||
        leaseObserved<observed||leaseObserved<measured||
        lease.quotaEvidenceDigest!==quotaObservationEvidenceDigest(o)||
        lease.estimateEvidenceDigest!==measuredWorkEvidenceDigest(e))throw Error('Lease not bound to exact work and evidence');
    truth(lease.atomicLeaseSnapshotVerified);truth(lease.terminalHoldAndRenewVerified);
    if(instant(lease.expiresAtMs)<horizon)throw Error('Insufficient lease horizon');
    const ps=indexed(p.windows),os=indexed(o.windows),es=indexed(e.windows),ls=indexed(lease.windows);
    equalKeys(ps,os);equalKeys(ps,es);equalKeys(ps,ls);
    let weeks=0,hardExceeded=false,resetTooClose=false,aheadOfPace=false;
    const windows:WindowPacing[]=[];
    for(const [key,policy] of ps){
      const ow=os.get(key)!,ew=es.get(key)!,lw=ls.get(key)!;
      const duration=whole(policy.durationMins,1,WEEK),kind=policy.kind;
      if(kind==='weekly'){if(duration!==WEEK||++weeks!==1)throw Error('Invalid weekly window');}
      else if(kind==='daily'){if(duration!==DAY)throw Error('Invalid daily window');}
      else if(kind==='short'){if(duration>=DAY)throw Error('Invalid short window');}
      else throw Error('Unknown window kind');
      // Deliberately do not infer a provider's reset from calendar time, a
      // countdown guess, an unknown row, or another provider's bucket.
      if(ow.durationMins!==duration||ow.resetSource!=='provider-reported')throw Error('Unknown reset/window');
      const reset=instant(ow.resetAtMs);
      if(reset<=now||reset>observed+duration*MINUTE||lw.resetAtMs!==reset)throw Error('Expired or mismatched reset');
      if(horizon>=reset)resetTooClose=true;
      const used=num(ow.usedPercent,0,100);
      if(ow.availablePercent!==undefined&&Math.abs(used+num(ow.availablePercent,0,100)-100)>0.01)
        throw Error('Contradictory used/available');
      const ceiling=num(policy.hardCeilingPercent,0.01,95);
      const margin=num(policy.uncertaintyMarginPercent,0.01,95);
      const review=num(policy.reviewReservePercent,0,95);
      if(margin+review>=ceiling||(kind==='weekly'&&target>ceiling))throw Error('Invalid reserve policy');
      whole(ew.sampleCount,3,1_000_000);
      const observedMax=num(ew.maxObservedPercent,0.000001,100);
      const request=num(ew.upperBoundPercent,0.000001,100);
      if(request<observedMax||num(lw.leasedRequestedPercent,0.000001,100)!==request)throw Error('Estimate/reservation mismatch');
      const held=num(lw.otherHeldPercent,0,100);
      const committed=used+held+request;
      const hardHeadroom=ceiling-committed-margin-review;
      if(hardHeadroom<0)hardExceeded=true;
      let pacedCeiling:number|undefined;
      if(kind==='weekly'){
        const elapsed=Math.max(0,Math.min(1,1-(reset-now)/(duration*MINUTE)));
        pacedCeiling=burst+(target-burst)*elapsed;
        if(committed>pacedCeiling)aheadOfPace=true;
      }
      windows.push({id:key,kind,resetAtMs:reset,usedPercent:used,projectedCommittedPercent:committed,
        reservedHeadroomPercent:margin+review,hardCeilingPercent:ceiling,hardHeadroomPercent:hardHeadroom,
        ...(pacedCeiling===undefined?{}:{pacedCeilingPercent:pacedCeiling})});
    }
    if(weeks!==1)throw Error('Verified weekly window required');
    if(resetTooClose)return result('blocked','reset-too-close',windows);
    if(hardExceeded)return result('blocked','hard-ceiling-exceeded',windows);
    if(aheadOfPace)return result('defer-for-pace','weekly-pace-ahead',windows);
    return result('candidate','within-observed-bounds',windows);
  }catch{
    // Do not surface raw provider responses, account identifiers or errors.
    return result('blocked','invalid-or-unverified-evidence');
  }
}
