/** Inactive, single-host synthetic quota reservation authority. No provider/IPC. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {IncludedQuotaPolicy,IncludedQuotaObservation,MeasuredWorkEstimate,IncludedQuotaPacingInput,
  QuotaScope,ReservationObservation,planIncludedQuotaPacing,quotaObservationEvidenceDigest,
  measuredWorkEvidenceDigest} from './includedQuotaPacing';

const SCALE=1_000_000, MAX_BYTES=4*1024*1024, MAX_RECORDS=2000;
const FRESH=60_000;
type Proof=IncludedQuotaPacingInput['proof'];
type State='held'|'claimed'|'ambiguous'|'terminal'|'reconciled'|'cancelled';
interface HeldWindow {id:string;resetAtMs:number;units:number;}
interface Entry {
  id:string;scope:QuotaScope;workId:string;workClass:string;planDigest:string;
  quotaDigest:string;bucketEvidenceDigest:string;estimateDigest:string;observedAtMs:number;createdAtMs:number;
  expiresAtMs:number;runtimeMs:number;windows:HeldWindow[];state:State;
  claimAtMs?:number;terminalAtMs?:number;terminalDigest?:string;reconcileDigest?:string;
}
interface Seen {scopeKey:string;observedAtMs:number;bucketEvidenceDigest:string;fenceAtMs?:number;windows:{id:string;resetAtMs:number;usedUnits:number;usedPercent:number}[];}
interface Ledger {version:3;authorityDigest:string;sequence:number;lastClock:number;entries:Entry[];seen:Seen[];
  unseenFences:{scopeKey:string;fenceAtMs:number}[];}
export interface ReservationRequest {
  workAvailable:boolean;planDigest:string;observation:IncludedQuotaObservation;estimate:MeasuredWorkEstimate;
}
export interface TerminalEvidence {reservationId:string;planDigest:string;terminalAtMs:number;terminalDigest:string}
export interface CoverageEvidence {
  terminal:TerminalEvidence;observation:IncludedQuotaObservation;
  /** Opaque correlation proof, never inferred from aggregate quota movement. */
  correlationDigest:string;
}
export interface QuotaLedgerConfig {
  /** Dedicated pre-provisioned 0700 directory, single authoritative local host. */
  privateRoot:string;excludedRoots:readonly string[];authorityId:string;
  /** Trusted exact model→provider bucket policy; all shared model policies must match. */
  policies:readonly IncludedQuotaPolicy[];
  /** Synthetic/trusted inputs only: future actual provenance verification required. */
  verifyObservation:(observation:Readonly<IncludedQuotaObservation>)=>boolean;
  verifyRequest:(request:Readonly<ReservationRequest>)=>Proof|undefined;
  verifyTerminal:(entry:Readonly<Entry>,evidence:Readonly<TerminalEvidence>)=>boolean;
  verifyCoverage:(entry:Readonly<Entry>,evidence:Readonly<CoverageEvidence>)=>boolean;
  clock?:()=>number;
}
export interface LedgerResult {
  decision:'held'|'duplicate'|'blocked'|'defer-for-pace'|'no-work'|'updated';
  reason:string;dispatchable:false;reservationId?:string;state?:State;
}
const out=(decision:LedgerResult['decision'],reason:string,e?:Entry):LedgerResult=>({
  decision,reason,dispatchable:false,...(e?{reservationId:e.id,state:e.state}:{})});
function check(x:unknown):asserts x {if(!x)throw Error('Invalid quota authority evidence');}
const id=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9._:-]{1,160}$/.test(x);
const digest=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const instant=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
const hash=(domain:string,value:unknown)=>createHash('sha256').update('bear-factory/quota-ledger/v3\0'+domain+'\0').update(JSON.stringify(value)).digest('hex');
const copy=<T>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
const bucket=(s:QuotaScope)=>JSON.stringify([s.providerId,s.accountRef,s.bucketId]);
const model=(s:QuotaScope)=>JSON.stringify([s.providerId,s.accountRef,s.bucketId,s.modelId]);
const validScope=(s:QuotaScope)=>s&&[s.providerId,s.accountRef,s.bucketId,s.modelId].every(id);
/** Canonical shared-window snapshot, independent only of the model alias within
 * the explicitly mapped bucket. Original model-specific digest remains bound. */
function bucketEvidence(o:IncludedQuotaObservation):string{
 return hash('bucket-evidence',quotaObservationEvidenceDigest({...o,scope:{...o.scope,modelId:'bucket-observation'}}));
}
function units(n:number,upper=true):number {
  check(typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=100);
  return upper?Math.ceil(n*SCALE):Math.floor(n*SCALE);
}
function sorted<T extends {id:string}>(rows:readonly T[]):T[]{
  return [...rows].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}
function same(a:unknown,b:unknown){return JSON.stringify(a)===JSON.stringify(b);}
function active(entry:Entry){return !['cancelled','reconciled'].includes(entry.state);}
function immutablePolicy(p:IncludedQuotaPolicy) {
  check(p.enabled===true&&p.completeWindowSetVerified===true&&validScope(p.scope));
  return {enabled:true,completeWindowSetVerified:true,scope:{providerId:p.scope.providerId,accountRef:p.scope.accountRef,
    bucketId:p.scope.bucketId,modelId:p.scope.modelId},weeklyTargetPercent:p.weeklyTargetPercent,
    initialBurstPercent:p.initialBurstPercent,resetGuardMs:p.resetGuardMs,
    windows:sorted(p.windows).map(w=>({id:w.id,kind:w.kind,durationMins:w.durationMins,
      hardCeilingPercent:w.hardCeilingPercent,uncertaintyMarginPercent:w.uncertaintyMarginPercent,
      reviewReservePercent:w.reviewReservePercent}))} as IncludedQuotaPolicy;
}
function sharedPolicy(p:IncludedQuotaPolicy){
  const {scope,...rest}=p;return rest;
}
export class IncludedQuotaLedger {
  private poisoned=false;
  private readonly root:string;
  private readonly uid:number;
  private readonly authorityDigest:string;
  private readonly policies:Map<string,IncludedQuotaPolicy>;
  private readonly excludedRoots:readonly string[];
  private readonly clock:()=>number;
  private readonly verifyObservation:QuotaLedgerConfig['verifyObservation'];
  private readonly verifyRequest:QuotaLedgerConfig['verifyRequest'];
  private readonly verifyTerminal:QuotaLedgerConfig['verifyTerminal'];
  private readonly verifyCoverage:QuotaLedgerConfig['verifyCoverage'];
  constructor(config:QuotaLedgerConfig){
    check(process.platform==='linux'&&typeof process.getuid==='function');
    this.uid=process.getuid();
    check(config&&id(config.authorityId)&&path.isAbsolute(config.privateRoot)&&path.resolve(config.privateRoot)===config.privateRoot&&config.privateRoot!=='/');
    check(Array.isArray(config.excludedRoots)&&config.excludedRoots.length<=100);
    this.root=config.privateRoot;this.excludedRoots=[...config.excludedRoots];
    check(typeof config.verifyObservation==='function'&&typeof config.verifyRequest==='function'&&typeof config.verifyTerminal==='function'&&typeof config.verifyCoverage==='function');
    this.verifyObservation=config.verifyObservation;this.verifyRequest=config.verifyRequest;this.verifyTerminal=config.verifyTerminal;this.verifyCoverage=config.verifyCoverage;
    this.clock=config.clock??Date.now;
    check(Array.isArray(config.policies)&&config.policies.length>0&&config.policies.length<=100);
    this.policies=new Map();const shared=new Map<string,unknown>(),routes=new Set<string>();
    for(const raw of config.policies){
      const p=immutablePolicy(raw),b=bucket(p.scope),m=model(p.scope),r=JSON.stringify([p.scope.providerId,p.scope.accountRef,p.scope.modelId]);
      check(!this.policies.has(m)&&!routes.has(r));routes.add(r);
      check(!shared.has(b)||same(shared.get(b),sharedPolicy(p)));shared.set(b,sharedPolicy(p));this.policies.set(m,p);
    }
    this.authorityDigest=hash('authority',[config.authorityId,[...this.policies].sort(([a],[b])=>a<b?-1:a>b?1:0)]);
    this.validateRoot();
  }
  private validateRoot(){
    for(const other of this.excludedRoots){
      check(typeof other==='string'&&path.isAbsolute(other)&&path.resolve(other)===other&&other!=='/'&&
        other!==this.root&&!other.startsWith(this.root+path.sep)&&!this.root.startsWith(other+path.sep)&&
        (!fs.existsSync(other)||fs.realpathSync(other)===other));
    }
    check(fs.realpathSync(this.root)===this.root);
    for(let d=this.root;;d=path.dirname(d)){
      const s=fs.lstatSync(d);
      check(s.isDirectory()&&!s.isSymbolicLink()&&(s.uid===0||s.uid===this.uid)&&
       ((s.mode&0o022)===0||(s.uid===0&&(s.mode&0o1000)!==0)));
      if(d===this.root)check(s.uid===this.uid&&(s.mode&0o777)===0o700);
      if(d===path.dirname(d))break;
    }
  }
  private now(){const n=this.clock();check(instant(n));return n;}
  private lock<T>(fn:()=>T):T {
    this.validateRoot();
    const lock=path.join(this.root,'.ledger-lock');
    fs.mkdirSync(lock,{mode:0o700}); // busy/crash-left => fail closed, never auto steal
    this.syncDir();
    this.poisoned=false;
    try {return fn();} finally {if(!this.poisoned){fs.rmdirSync(lock);this.syncDir();}}
  }
  private syncDir(){
    const fd=fs.openSync(this.root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
    try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  }
  private get file(){return path.join(this.root,'ledger.json');}
  private get marker(){return path.join(this.root,'authority.identity');}
  private verifyMarker(){const fd=fs.openSync(this.marker,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{
    const st=fs.fstatSync(fd);check(this.safe(st)&&st.size===64&&fs.readFileSync(fd,'utf8')===this.authorityDigest);
  }finally{fs.closeSync(fd);}}
  private createMarker(){try{
    const fd=fs.openSync(this.marker,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    try{fs.writeFileSync(fd,this.authorityDigest,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    this.syncDir();
  }catch(error){this.poisoned=true;throw error;}}
  private safe(s:fs.Stats){return s.isFile()&&s.uid===this.uid&&(s.mode&0o777)===0o600&&s.nlink===1&&s.size>0&&s.size<=MAX_BYTES;}
  private read():Ledger {
    this.verifyMarker();const before=fs.lstatSync(this.file);check(this.safe(before));
    const fd=fs.openSync(this.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      const s=fs.fstatSync(fd);check(this.safe(s)&&s.dev===before.dev&&s.ino===before.ino&&s.size===before.size&&s.ctimeMs===before.ctimeMs);
      const data=fs.readFileSync(fd),end=fs.fstatSync(fd);
      check(data.length===s.size&&this.safe(end)&&end.ctimeMs===s.ctimeMs&&end.mtimeMs===s.mtimeMs);
      const encoded=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);
      const raw=JSON.parse(encoded) as {payload:Ledger;digest:string};
      check(JSON.stringify(raw)===encoded&&raw.digest===hash('snapshot',raw.payload));
      const l=raw.payload;
      check(l.version===3&&l.authorityDigest===this.authorityDigest&&Number.isSafeInteger(l.sequence)&&l.sequence>=0&&
        instant(l.lastClock)&&Array.isArray(l.entries)&&l.entries.length<=MAX_RECORDS&&Array.isArray(l.seen)&&l.seen.length<=100&&Array.isArray(l.unseenFences)&&l.unseenFences.length<=100);
      // The digest catches accidental corruption, not a malicious same-UID writer.
      // Independently validate the critical accounting fields on every read.
      const ids=new Set<string>(),works=new Set<string>(),seen=new Set<string>();
      for(const e of l.entries){
        check(id(e.id)&&id(e.workId)&&id(e.workClass)&&validScope(e.scope)&&this.policies.has(model(e.scope))&&
          digest(e.planDigest)&&digest(e.quotaDigest)&&digest(e.bucketEvidenceDigest)&&digest(e.estimateDigest)&&instant(e.createdAtMs)&&instant(e.observedAtMs)&&
          e.observedAtMs<=e.createdAtMs&&instant(e.expiresAtMs)&&instant(e.runtimeMs)&&e.expiresAtMs>=e.createdAtMs+e.runtimeMs&&
          ['held','claimed','ambiguous','terminal','reconciled','cancelled'].includes(e.state)&&!ids.has(e.id)&&!works.has(e.workId));
        ids.add(e.id);works.add(e.workId);
        const p=this.policies.get(model(e.scope))!;
        check(Array.isArray(e.windows)&&same(e.windows.map(w=>w.id),p.windows.map(w=>w.id))&&
          e.windows.every(w=>instant(w.resetAtMs)&&Number.isSafeInteger(w.units)&&w.units>0&&w.units<=100*SCALE));
        if(['claimed','ambiguous','terminal','reconciled'].includes(e.state))
          check(instant(e.claimAtMs)&&e.claimAtMs>=e.createdAtMs&&e.claimAtMs<=e.expiresAtMs);
        if(['terminal','reconciled'].includes(e.state))
          check(instant(e.terminalAtMs)&&e.terminalAtMs>=e.claimAtMs!&&digest(e.terminalDigest));
        if(e.state==='reconciled')check(digest(e.reconcileDigest));
      }
      for(const s of l.seen){
        const p=[...this.policies.values()].find(x=>bucket(x.scope)===s.scopeKey);
        check(p&&!seen.has(s.scopeKey)&&instant(s.observedAtMs)&&s.observedAtMs<=l.lastClock&&digest(s.bucketEvidenceDigest)&&
          (s.fenceAtMs===undefined||instant(s.fenceAtMs)&&s.fenceAtMs>=s.observedAtMs&&s.fenceAtMs<=l.lastClock)&&Array.isArray(s.windows)&&
          same(s.windows.map(w=>w.id),p.windows.map(w=>w.id))&&s.windows.every(w=>instant(w.resetAtMs)&&
          Number.isSafeInteger(w.usedUnits)&&w.usedUnits>=0&&w.usedUnits<=100*SCALE&&units(w.usedPercent)===w.usedUnits));seen.add(s.scopeKey);
      }
      for(const f of l.unseenFences){
        check([...this.policies.values()].some(p=>bucket(p.scope)===f.scopeKey)&&!seen.has(f.scopeKey)&&
          instant(f.fenceAtMs)&&f.fenceAtMs<=l.lastClock);seen.add(f.scopeKey);
      }
      return l;
    }finally{fs.closeSync(fd);}
  }
  private write(l:Ledger,initial=false){
    try {
    const encoded=JSON.stringify({payload:l,digest:hash('snapshot',l)});
    check(Buffer.byteLength(encoded)<=MAX_BYTES);
    const tmp=path.join(this.root,'.tmp-'+randomUUID());
    const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    try{fs.writeFileSync(fd,encoded,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    // No cleanup after ambiguous write error. Orphan temp blocks all future operations.
    if(initial){fs.linkSync(tmp,this.file);fs.unlinkSync(tmp);}
    else fs.renameSync(tmp,this.file);
    this.syncDir();
    } catch (error) {this.poisoned=true;throw error;}
  }
  private checkEntriesOnDisk(initial=false){
    const names=fs.readdirSync(this.root);
    check(names.every(n=>n==='.ledger-lock'||(!initial&&(n==='ledger.json'||n==='authority.identity'))));
  }
  /** Explicit one-time setup only, not invoked by reserve/claim/recovery. */
  initialize():void{
    this.lock(()=>{
      this.checkEntriesOnDisk(true);this.createMarker();
      this.write({version:3,authorityDigest:this.authorityDigest,sequence:0,lastClock:this.now(),entries:[],seen:[],unseenFences:[]},true);
    });
  }
  private mutate(fn:(l:Ledger,now:number)=>LedgerResult):LedgerResult {
    try{return this.lock(()=>{
      this.checkEntriesOnDisk();const l=this.read(),now=this.now();check(now>=l.lastClock);
      const r=fn(l,now);l.lastClock=now;l.sequence++;check(Number.isSafeInteger(l.sequence));
      this.write(l);return r;
    });}catch{return out('blocked','authority-unavailable-or-invalid');}
  }
  private observe(l:Ledger,o:IncludedQuotaObservation,now:number,p:IncludedQuotaPolicy):Seen{
    check(model(o.scope)===model(p.scope)&&instant(o.observedAtMs)&&o.observedAtMs<=now&&now-o.observedAtMs<=FRESH);
    quotaObservationEvidenceDigest(o);
    const windows=sorted(o.windows);check(same(windows.map(w=>w.id),p.windows.map(w=>w.id)));
    const b=bucket(o.scope),prior=l.seen.find(s=>s.scopeKey===b);
    const unseenFence=l.unseenFences.find(f=>f.scopeKey===b);
    check((prior?.fenceAtMs===undefined||o.observedAtMs>prior.fenceAtMs)&&
      (!unseenFence||o.observedAtMs>unseenFence.fenceAtMs));
    const incomingDigest=bucketEvidence(o);
    // Same timestamp is one immutable shared-window snapshot, not an update
    // sequence. Even numerically identical observations with different exact
    // fields are a contradiction; ingestTrusted durably fences the epoch.
    check(!prior||o.observedAtMs!==prior.observedAtMs||incomingDigest===prior.bucketEvidenceDigest);
    const seen:Seen={scopeKey:b,observedAtMs:o.observedAtMs,bucketEvidenceDigest:incomingDigest,windows:windows.map((w,i)=>{
      const wp=p.windows[i],reset=w.resetAtMs;
      check(w.durationMins===wp.durationMins&&instant(reset)&&reset>now&&reset<=o.observedAtMs+wp.durationMins*60_000);
      if(w.availablePercent!==undefined)check(Math.abs(w.usedPercent+w.availablePercent-100)<=0.01);
      const usedUnits=units(w.usedPercent),prev=prior?.windows[i];
      if(prev){
        check(o.observedAtMs>=prior!.observedAtMs);
        if(reset===prev.resetAtMs)check(w.usedPercent>=prev.usedPercent&&(o.observedAtMs!==prior!.observedAtMs||w.usedPercent===prev.usedPercent));
        else check(reset>prev.resetAtMs&&o.observedAtMs>=prev.resetAtMs&&o.observedAtMs>prior!.observedAtMs&&
          !l.entries.some(e=>bucket(e.scope)===b&&active(e)));
      }
      return {id:w.id,resetAtMs:reset,usedUnits,usedPercent:w.usedPercent};
    })};
    return seen;
  }
  private setSeen(l:Ledger,s:Seen){l.seen=l.seen.filter(x=>x.scopeKey!==s.scopeKey);
    l.unseenFences=l.unseenFences.filter(x=>x.scopeKey!==s.scopeKey);l.seen.push(s);}
  /** Commit authenticated quota independently of the attempted work. A rejected
   * estimate/plan/terminal proof must never erase known newer capacity data. */
  private ingestTrusted(l:Ledger,o:IncludedQuotaObservation,p:IncludedQuotaPolicy,now:number):Seen|undefined{
    check(this.verifyObservation(copy(o))===true);
    try{const s=this.observe(l,o,now,p);this.setSeen(l,s);return s;}
    catch{
      const prior=l.seen.find(s=>s.scopeKey===bucket(o.scope));
      // Stale genuinely older inputs cannot overwrite the newest observation.
      // A newer/equal trusted but contradictory/unknown observation fences old
      // claims until a strictly newer valid snapshot can be committed.
      const at=instant(o.observedAtMs)?Math.min(o.observedAtMs,now):now;
      if(prior&&(!instant(o.observedAtMs)||o.observedAtMs>=prior.observedAtMs)){
        prior.fenceAtMs=Math.max(prior.fenceAtMs??0,prior.observedAtMs,at);
      }else if(!prior){
        // A trusted unavailable/malformed observation may be the first ever
        // observation. Retain the fence even without a usable snapshot so an
        // older later-arriving valid result cannot initialize the bucket.
        const key=bucket(o.scope),existing=l.unseenFences.find(f=>f.scopeKey===key);
        if(existing)existing.fenceAtMs=Math.max(existing.fenceAtMs,at);
        else l.unseenFences.push({scopeKey:key,fenceAtMs:at});
      }
      return undefined;
    }
  }
  reserve(raw:ReservationRequest):LedgerResult{
    return this.mutate((l,now)=>{
      const o=copy(raw.observation);check(validScope(o.scope));
      const p=this.policies.get(model(o.scope));check(p);
      const seen=this.ingestTrusted(l,o,p,now);
      try {
      const request={...copy(raw),observation:o};check(typeof request.workAvailable==='boolean');
      if(!request.workAvailable)return out('no-work','no-eligible-work');
      const e=request.estimate;
      check(digest(request.planDigest)&&model(o.scope)===model(e.scope)&&id(e.workId)&&id(e.boundedWorkClass));
      const proof=this.verifyRequest(copy(request));check(proof);
      const qDigest=quotaObservationEvidenceDigest(o),eDigest=measuredWorkEvidenceDigest(e);
      const prior=l.entries.find(x=>x.workId===e.workId);
      if(prior){
        check(prior.planDigest===request.planDigest&&prior.quotaDigest===qDigest&&prior.estimateDigest===eDigest&&model(prior.scope)===model(o.scope));
        return out('duplicate','existing-work-record',prior); // never another claim
      }
      check(seen&&l.entries.length<MAX_RECORDS);
      const est=sorted(e.windows);
      check(same(est.map(w=>w.id),p.windows.map(w=>w.id)));
      const held=l.entries.filter(x=>bucket(x.scope)===bucket(o.scope)&&active(x));
      // Any still active hold from a different exact reset blocks the bucket.
      check(held.every(x=>x.windows.every((w,i)=>w.resetAtMs===seen.windows[i].resetAtMs)));
      const windows:HeldWindow[]=seen.windows.map((w,i)=>({id:w.id,resetAtMs:w.resetAtMs,units:units(est[i].upperBoundPercent)}));
      const totals=windows.map((w,i)=>held.reduce((sum,h)=>sum+h.windows[i].units,0));
      const expiry=Math.min(now+FRESH+e.maxRuntimeMs+p.resetGuardMs,...windows.map(w=>w.resetAtMs-1));check(instant(expiry));
      const reservation:ReservationObservation={scope:e.scope,workId:e.workId,boundedWorkClass:e.boundedWorkClass,
        reservationId:randomUUID(),observedAtMs:now,expiresAtMs:expiry,quotaObservedAtMs:o.observedAtMs,
        estimateMeasuredAtMs:e.measuredAtMs,maxRuntimeMs:e.maxRuntimeMs,quotaEvidenceDigest:qDigest,estimateEvidenceDigest:eDigest,
        atomicLeaseSnapshotVerified:true,terminalHoldAndRenewVerified:true,windows:windows.map((w,i)=>({
          id:w.id,resetAtMs:w.resetAtMs,otherHeldPercent:totals[i]/SCALE,leasedRequestedPercent:est[i].upperBoundPercent}))};
      const plan=planIncludedQuotaPacing({nowMs:now,workAvailable:true,workId:e.workId,boundedWorkClass:e.boundedWorkClass,
        policy:p,observation:o,estimate:e,reservation,proof});
      if(plan.reason==='invalid-or-unverified-evidence')throw Error('Invalid planning input');
      // Independent integer ceiling check rounds costs UP and ceilings DOWN.
      if(windows.some((w,i)=>seen.windows[i].usedUnits+totals[i]+w.units+units(p.windows[i].uncertaintyMarginPercent)+
        units(p.windows[i].reviewReservePercent)>units(p.windows[i].hardCeilingPercent,false)))return out('blocked','integer-hard-ceiling');
      if(plan.decision!=='candidate')return out(plan.decision==='defer-for-pace'?'defer-for-pace':'blocked',plan.reason);
      const entry:Entry={id:reservation.reservationId,scope:copy(e.scope),workId:e.workId,workClass:e.boundedWorkClass,
        planDigest:request.planDigest,quotaDigest:qDigest,bucketEvidenceDigest:seen.bucketEvidenceDigest,estimateDigest:eDigest,observedAtMs:o.observedAtMs,
        createdAtMs:now,expiresAtMs:expiry,runtimeMs:e.maxRuntimeMs,windows,state:'held'};
      l.entries.push(entry);return out('held','durable-synthetic-hold',entry);
      } catch {return out('blocked','work-evidence-or-planning-invalid');}
    });
  }
  /** Simulate the durable pre-send claim. No network, command or usable dispatch capability. */
  claim(reservationId:string,planDigest:string):LedgerResult{
    return this.mutate((l,now)=>{
      const e=l.entries.find(x=>x.id===reservationId);check(e&&e.planDigest===planDigest);
      if(e.state!=='held')return out('blocked','already-decided-no-retry',e);
      const s=l.seen.find(v=>v.scopeKey===bucket(e.scope));
      const p=this.policies.get(model(e.scope))!;
      check(s&&s.fenceAtMs===undefined&&s.observedAtMs===e.observedAtMs&&s.bucketEvidenceDigest===e.bucketEvidenceDigest&&now-e.observedAtMs<=FRESH&&now+e.runtimeMs+p.resetGuardMs<=e.expiresAtMs&&
        e.windows.every(w=>now+e.runtimeMs+p.resetGuardMs<w.resetAtMs));
      e.state='claimed';e.claimAtMs=now;return out('updated','synthetic-claim-only',e);
    });
  }
  cancelUnclaimed(reservationId:string,planDigest:string):LedgerResult{
    return this.mutate(l=>{const e=l.entries.find(x=>x.id===reservationId);check(e&&e.planDigest===planDigest&&e.state==='held');
      e.state='cancelled';return out('updated','explicit-unclaimed-cancellation',e);});
  }
  markAmbiguous(reservationId:string,planDigest:string):LedgerResult{
    return this.mutate(l=>{const e=l.entries.find(x=>x.id===reservationId);check(e&&e.planDigest===planDigest&&e.state==='claimed');
      e.state='ambiguous';return out('updated','hold-retained-no-retry',e);});
  }
  terminal(raw:TerminalEvidence):LedgerResult{
    return this.mutate((l,now)=>{
      const t=copy(raw),e=l.entries.find(x=>x.id===t.reservationId);
      check(e&&e.planDigest===t.planDigest&&['claimed','ambiguous'].includes(e.state)&&
        instant(t.terminalAtMs)&&t.terminalAtMs>=e.claimAtMs!&&t.terminalAtMs<=now&&digest(t.terminalDigest)&&
        this.verifyTerminal(copy(e),copy(t))===true);
      e.state='terminal';e.terminalAtMs=t.terminalAtMs;e.terminalDigest=t.terminalDigest;
      return out('updated','terminal-hold-awaiting-coverage',e);
    });
  }
  reconcile(raw:CoverageEvidence):LedgerResult{
    return this.mutate((l,now)=>{
      const o=copy(raw.observation);check(validScope(o.scope));const op=this.policies.get(model(o.scope));check(op);
      const s=this.ingestTrusted(l,o,op,now);
      try {
      const c={...copy(raw),observation:o},t=c.terminal,e=l.entries.find(x=>x.id===t.reservationId);
      check(e&&e.state==='terminal'&&e.planDigest===t.planDigest&&e.terminalAtMs===t.terminalAtMs&&
        e.terminalDigest===t.terminalDigest&&digest(c.correlationDigest)&&c.observation.observedAtMs>t.terminalAtMs&&
        this.verifyCoverage(copy(e),copy(c))===true);
      check(s&&model(c.observation.scope)===model(e.scope));
      // Stage 1 has no cross-reset attribution authority.
      check(e.windows.every((w,i)=>w.resetAtMs===s.windows[i].resetAtMs));
      e.state='reconciled';e.reconcileDigest=hash('coverage',[c.correlationDigest,quotaObservationEvidenceDigest(c.observation),e.terminalDigest]);
      return out('updated','synthetic-verified-coverage',e);
      } catch {return out('blocked','terminal-coverage-unverified');}
    });
  }
}
