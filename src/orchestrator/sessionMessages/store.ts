import * as fs from 'fs';
import * as path from 'path';
import {randomUUID} from 'crypto';
import type {SessionObservationSnapshot} from '../dashboard/sessionObservations';
import {MESSAGE_MAX_RECORD_BYTES,MessageEnvelope,MessageRequest,OwnerProvenance,RecordAuthenticator,ResolveRoute,VerifyOwner,
 freshRoute,makeEnvelope,parseMessageRequest,parseOwnerProvenance,parseSafeRoute,signEnvelope,verifyEnvelope,uuid,digest} from './protocol';
import {BlockReason,DeliveryClaim,makeClaim,makeReceipt,TerminalReceipt,TerminalState,verifyClaim,verifyReceipt} from './receipt';

const MAX_RECORDS=1000;
const DIRS=['requests','decisions','receipts'] as const;
type Lane=typeof DIRS[number];
export interface MessageStoreConfig {
 /** Pre-provisioned 0700 dedicated service directory outside all existing queues. */
 privateRoot:string;
 /** Trusted clock injection for deterministic fixture tests only. */
 clock?:()=>number;
 /** Known other private queue roots; deployment must supply all applicable paths. */
 excludedRoots:readonly string[];
 /** Application must independently verify actual owner authorization before returning provenance. */
 verifyOwner:VerifyOwner;
 /** Trusted private resolver; the delivery worker re-resolves immediately before claiming. */
 resolveRoute:ResolveRoute;
 authenticator:RecordAuthenticator;
}
export interface IntakeResult {requestId:string;duplicate:boolean;requestedAt:string;expiresAt:string;state:MessageStatus['state'];}
export interface MessageReceiptSummary {state:TerminalState;reason:BlockReason;checkedAt:string;acknowledgmentRecorded:boolean;}
export type MessageStatus={state:'queued'|'delivery-uncertain';requestId:string;expiresAt:string}|{state:TerminalState;requestId:string;expiresAt:string;receipt:MessageReceiptSummary};
export type ClaimResult={state:'claimed';envelope:MessageEnvelope;claim:DeliveryClaim}|{state:'not-claimed';status:MessageStatus};

function missing(e:unknown):boolean{return (e as NodeJS.ErrnoException)?.code==='ENOENT';}
function existing(e:unknown):boolean{return (e as NodeJS.ErrnoException)?.code==='EEXIST';}
function nowCheck(now:number){if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('Invalid clock');}

/** Only trusted dedicated same-UID service processes may use these paths. A
 * deliberately unsupported platform fails closed instead of silently ignoring
 * the owner/mode checks. No shell, networking or provider adapter is present. */
export class SessionMessageStore {
 private readonly root:string;
 private readonly uid:number;
 private readonly config:MessageStoreConfig;
 constructor(config:MessageStoreConfig){
  if(process.platform!=='linux'||typeof process.getuid!=='function')throw Error('Protected messaging store requires Linux');
  this.uid=process.getuid();
  if(!config||typeof config.privateRoot!=='string'||!path.isAbsolute(config.privateRoot)||path.resolve(config.privateRoot)!==config.privateRoot||config.privateRoot==='/'||typeof config.verifyOwner!=='function'||typeof config.resolveRoute!=='function'||!config.authenticator||typeof config.authenticator.sign!=='function'||typeof config.authenticator.verify!=='function')throw Error('Invalid private message lane config');
  this.root=config.privateRoot;this.config=config;
  if(config.clock!==undefined&&typeof config.clock!=='function')throw Error('Invalid trusted clock');
  if(!Array.isArray(config.excludedRoots)||config.excludedRoots.length>100||config.excludedRoots.some(other=>typeof other!=='string'||!path.isAbsolute(other)||path.resolve(other)!==other||other==='/'||other===this.root||other.startsWith(this.root+path.sep)||this.root.startsWith(other+path.sep)||fs.existsSync(other)&&fs.realpathSync(other)!==other))throw Error('Message lane exclusions must be explicit, canonical and disjoint');
  this.validateDirectories();
 }
 private time():number{const t=this.config.clock?this.config.clock():Date.now();nowCheck(t);return t;}
 private validateDirectories(){
  // Reject symlink/replaceable ancestor paths. Root-owned sticky /tmp is
  // safe for a correctly owned private root (also used by isolated tests).
  if(fs.realpathSync(this.root)!==this.root)throw Error('Unsafe private lane path');
  for(let dir=path.dirname(this.root);;dir=path.dirname(dir)){
   const st=fs.lstatSync(dir);
   if(!st.isDirectory()||st.isSymbolicLink()||(st.uid!==0&&st.uid!==this.uid)||((st.mode&0o022)!==0&&!(st.uid===0&&(st.mode&0o1000)!==0)))throw Error('Unsafe private lane hierarchy');
   if(dir===path.dirname(dir))break;
  }
  for(const p of [this.root,...DIRS.map(d=>path.join(this.root,d))]){
   const st=fs.lstatSync(p);
   if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==this.uid||(st.mode&0o077)!==0||(st.mode&0o700)!==0o700||fs.realpathSync(p)!==p)throw Error('Unsafe private lane directory');
  }
  // Distinct inodes guard an incorrectly provisioned overlapping lane.
  const dirs=[this.root,...DIRS.map(d=>path.join(this.root,d))].map(d=>{const s=fs.lstatSync(d);return s.dev+':'+s.ino;});
  if(new Set(dirs).size!==dirs.length)throw Error('Private lane directories must be distinct');
 }
 private file(lane:Lane,id:string){
  if(!uuid(id))throw Error('Invalid request ID');
  return path.join(this.root,lane,id+'.json');
 }
 private safeFile(st:fs.Stats){
  return st.isFile()&&!st.isSymbolicLink()&&st.uid===this.uid&&(st.mode&0o077)===0&&(st.mode&0o600)===0o600&&st.nlink===1&&st.size>0&&st.size<=MESSAGE_MAX_RECORD_BYTES;
 }
 private read(lane:Lane,id:string):unknown|undefined{
  this.validateDirectories();const file=this.file(lane,id);
  let before:fs.Stats;
  try{before=fs.lstatSync(file);}catch(e){if(missing(e))return undefined;throw e;}
  if(!this.safeFile(before)||fs.realpathSync(file)!==file)throw Error('Unsafe private message record');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
   const current=fs.fstatSync(fd);
   if(!this.safeFile(current)||current.dev!==before.dev||current.ino!==before.ino||current.size!==before.size||current.mtimeMs!==before.mtimeMs||current.ctimeMs!==before.ctimeMs)throw Error('Changing private message record');
   const data=Buffer.alloc(current.size+1);let n=0;
   while(n<data.length){const got=fs.readSync(fd,data,n,data.length-n,null);if(!got)break;n+=got;}
   const end=fs.fstatSync(fd);
   if(!this.safeFile(end)||n!==current.size||end.size!==current.size||end.mtimeMs!==current.mtimeMs||end.ctimeMs!==current.ctimeMs)throw Error('Changing private message record');
   const encoded=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,n)),raw=JSON.parse(encoded);
   // Internal records are generated by this store, so require its exact
   // compact JSON representation (also rejects duplicate names and edits).
   if(JSON.stringify(raw)!==encoded)throw Error('Non-canonical private message record');
   return raw;
  }finally{fs.closeSync(fd);}
 }
 private checkCapacity(dir:string){
  const d=fs.opendirSync(dir);let count=0;
  try{for(let entry=d.readSync();entry!==null;entry=d.readSync()){if(entry.name==='.publish-lock')continue;if(++count>=MAX_RECORDS)throw Error('Private message lane capacity reached');}}
  finally{d.closeSync();}
 }
 /** Fully written, synced temp file then exclusive hard-link publication. No
  * overwrite; a crash before unlink may leave nlink > 1, intentionally
  * unreadable/fail-closed. No automatic cleanup or retention renewal. */
 private publish(lane:Lane,id:string,record:unknown):boolean{
  this.validateDirectories();
  const file=this.file(lane,id),dir=path.dirname(file),encoded=JSON.stringify(record),bytes=Buffer.byteLength(encoded);
  if(bytes<1||bytes>MESSAGE_MAX_RECORD_BYTES)throw Error('Private message record too large');
  // Serialize publication per lane to enforce a hard file-count cap. A busy
  // or crash-left lock fails closed; no automatic removal/retry of claims.
  const lock=path.join(dir,'.publish-lock');
  try{fs.mkdirSync(lock,{mode:0o700});}catch(e){if(existing(e))throw Error('Private message lane busy; no write performed');throw e;}
  try{
   this.checkCapacity(dir);
   const tmp=path.join(dir,'.tmp-'+randomUUID());
   const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
   try{fs.writeFileSync(fd,encoded,'utf8');fs.fsyncSync(fd);}catch(e){try{fs.unlinkSync(tmp);}finally{fs.closeSync(fd);}throw e;}
   fs.closeSync(fd);
   let won=false;
   try{fs.linkSync(tmp,file);won=true;}
   catch(e){if(!existing(e))throw e;}
   finally{fs.unlinkSync(tmp);}
   // A winning claim is never returned until its directory entry is durable.
   const dfd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
   try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
   return won;
  }finally{fs.rmdirSync(lock);}
 }
 private readEnvelope(id:string):MessageEnvelope|undefined{
  const raw=this.read('requests',id);
  if(raw===undefined)return undefined;
  const e=verifyEnvelope(raw,this.config.authenticator);
  if(e.request.requestId!==id)throw Error('Request filename identity mismatch');
  return e;
 }
 private readDecision(e:MessageEnvelope):{claim?:DeliveryClaim;receipt?:TerminalReceipt}{
  const raw=this.read('decisions',e.request.requestId);
  if(raw===undefined)return {};
  // The discriminant is not trusted until binding and signature are verified.
  const kind=(raw as {payload?:{kind?:unknown}})?.payload?.kind;
  if(kind==='session-message-claim')return {claim:verifyClaim(raw,e,this.config.authenticator)};
  if(kind==='session-message-receipt')return {receipt:verifyReceipt(raw,e,undefined,this.config.authenticator)};
  throw Error('Invalid decision kind');
 }
 private readOutcome(e:MessageEnvelope,d:{claim?:DeliveryClaim;receipt?:TerminalReceipt}):TerminalReceipt|undefined{
  const raw=this.read('receipts',e.request.requestId);
  if(raw!==undefined&&!d.claim)throw Error('Outcome without durable claim');
  return d.receipt??(raw!==undefined?verifyReceipt(raw,e,d.claim,this.config.authenticator):undefined);
 }
 private status(e:MessageEnvelope):MessageStatus{
  const d=this.readDecision(e),receipt=this.readOutcome(e,d);
  if(receipt)return {state:receipt.state,requestId:e.request.requestId,expiresAt:e.expiresAt,receipt:{state:receipt.state,reason:receipt.reason,checkedAt:receipt.checkedAt,acknowledgmentRecorded:receipt.ackDigest!==null}};
  return {state:d.claim?'delivery-uncertain':'queued',requestId:e.request.requestId,expiresAt:e.expiresAt};
 }
 private duplicate(e:MessageEnvelope,request:MessageRequest,owner:OwnerProvenance):IntakeResult{
  if(e.owner.ownerRef!==owner.ownerRef||e.owner.authority!==owner.authority||e.request.alias!==request.alias||e.request.expectedRevision!==request.expectedRevision||e.request.text!==request.text)throw Error('Conflicting request ID');
  return {requestId:request.requestId,duplicate:true,requestedAt:e.requestedAt,expiresAt:e.expiresAt,state:this.status(e).state};
 }
 /** The application must authenticate before calling (callback is still required).
  * This method never treats a browser field, provider output or a snapshot as
  * authorization. Exact duplicate retries do not requeue or extend earlier TTL. */
 intake(raw:unknown,authContext:unknown,snapshot:SessionObservationSnapshot):IntakeResult{
  const request=parseMessageRequest(raw);
  const owner=parseOwnerProvenance(this.config.verifyOwner(authContext,Object.freeze({...request})));
  if(Date.parse(owner.authorizedUntil)<=this.time())throw Error('Owner authorization expired');
  this.validateDirectories();
  const prior=this.readEnvelope(request.requestId);
  if(prior)return this.duplicate(prior,request,owner);
  const route=parseSafeRoute(this.config.resolveRoute(request.alias));
  const e=makeEnvelope(request,owner,snapshot,route,this.time());
  if(this.publish('requests',request.requestId,signEnvelope(e,this.config.authenticator)))
   return {requestId:request.requestId,duplicate:false,requestedAt:e.requestedAt,expiresAt:e.expiresAt,state:'queued'};
  const winner=this.readEnvelope(request.requestId);
  if(!winner)throw Error('Concurrent request unavailable');
  return this.duplicate(winner,request,owner);
 }
 /** Internal trusted status lookup only; a future HTTP layer must independently
  * authenticate reads. It never echoes owner text, route/credential identifiers. */
 getStatus(id:string):MessageStatus|undefined{
  const e=this.readEnvelope(id);return e?this.status(e):undefined;
 }
 /** Owner-bound status access for a trusted authenticated browser broker.
  * Different owner/authority and missing records are indistinguishable. */
 getBrowserOwnerStatus(id:string,ownerRef:string):MessageStatus|undefined{
  if(!digest(ownerRef))throw Error('Invalid owner reference');
  const e=this.readEnvelope(id);
  return e?.owner.authority==='owner-browser'&&e.owner.ownerRef===ownerRef?this.status(e):undefined;
 }
 /** Competing workers race on ONE exclusive decision file (either a claim or
  * a terminal pre-delivery refusal). Only a winning new claim returns the
  * message payload. Any existing claim is deliberately uncertain/no-retry. */
 claimForDelivery(id:string,snapshot:SessionObservationSnapshot):ClaimResult{
  const e=this.readEnvelope(id);if(!e)throw Error('Unknown request');
  const prior=this.status(e);if(prior.state!=='queued')return {state:'not-claimed',status:prior};
  let checkedAt=this.time();
  if(checkedAt<Date.parse(e.requestedAt))throw Error('Clock precedes request');
  let refusal:'expired'|'blocked'|undefined;
  if(checkedAt>=Date.parse(e.expiresAt))refusal='expired';
  else{
   try{
    const route=parseSafeRoute(this.config.resolveRoute(e.request.alias));
    checkedAt=this.time();
    if(checkedAt<Date.parse(e.requestedAt))throw Error('Clock regressed');
    if(checkedAt>=Date.parse(e.expiresAt))refusal='expired';
    else {
     freshRoute(e.request,snapshot,route,checkedAt);
     if(route.source!==e.source||route.routeBinding!==e.routeBinding||route.policyRevision!==e.policyRevision)throw Error('Private route changed');
    }
   }catch{refusal='blocked';}
  }
  if(refusal){
   this.publish('decisions',id,makeReceipt(e,undefined,refusal,refusal==='expired'?'expired':'route-unavailable',null,checkedAt,this.config.authenticator));
   return {state:'not-claimed',status:this.status(e)};
  }
  const signed=makeClaim(e,checkedAt,this.config.authenticator);
  if(this.publish('decisions',id,signed)){
   const after=this.time();
   // Durable I/O may consume the remaining TTL. Do not expose a late payload
   // or authorize a second attempt. An eventual provider adapter still must
   // verify current route/expiry immediately before its actual send.
   if(after<checkedAt||after>=Date.parse(e.expiresAt))return {state:'not-claimed',status:this.status(e)};
   return {state:'claimed',envelope:e,claim:signed.payload};
  }
  return {state:'not-claimed',status:this.status(e)};
 }
 /** Trusted worker records a concrete exact acknowledgement, or ambiguity.
  * Never retry a claimed or terminal message. Provider acceptance must not
  * be called recipient delivery without separate authoritative evidence. */
 recordOutcome(id:string,claimId:string,state:TerminalState,reason:BlockReason,ackDigest:string|null):MessageStatus{
  const e=this.readEnvelope(id);if(!e||!uuid(claimId))throw Error('Unknown claim');
  const d=this.readDecision(e);if(!d.claim||d.claim.claimId!==claimId)throw Error('Claim does not authorize outcome');
  const signed=makeReceipt(e,d.claim,state,reason,ackDigest,this.time(),this.config.authenticator);
  const same=(prior:TerminalReceipt|undefined)=>prior!==undefined&&prior.state===state&&prior.reason===reason&&prior.ackDigest===ackDigest;
  const current=this.readOutcome(e,d);
  if(current){if(same(current))return this.status(e);throw Error('Conflicting delivery outcome');}
  if(!this.publish('receipts',id,signed)){
   if(same(this.readOutcome(e,d)))return this.status(e);throw Error('Conflicting delivery outcome');
  }
  return this.status(e);
 }
}
