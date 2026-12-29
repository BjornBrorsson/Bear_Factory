import {createHash,createHmac,timingSafeEqual} from 'crypto';
import type {SessionObservationSnapshot} from '../dashboard/sessionObservations';
import {SESSION_FRESHNESS_MS} from '../dashboard/sessionObservations';

export const MESSAGE_MAX_REQUEST_BYTES=16*1024;
export const MESSAGE_MAX_RECORD_BYTES=16*1024;
export const MESSAGE_TTL_MS=120_000;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX64=/^[a-f0-9]{64}$/;
export const uuid=(v:unknown):v is string=>typeof v==='string'&&UUID.test(v);
export const digest=(v:unknown):v is string=>typeof v==='string'&&HEX64.test(v);
export function strictRecord(value:unknown,keys:readonly string[]):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('Invalid object');
 const obj=value as Record<string,unknown>;
 const own=Reflect.ownKeys(obj);
 if(own.length!==keys.length||keys.some(k=>!Object.prototype.hasOwnProperty.call(obj,k))||own.some(k=>typeof k!=='string'||!keys.includes(k)||!Object.getOwnPropertyDescriptor(obj,k)?.enumerable||!Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(obj,k),'value')))throw Error('Unexpected field');
 return obj;
}
export function instant(v:unknown):string{
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(Date.parse(v)).toISOString()!==v)throw Error('Invalid timestamp');
 return v;
}
function checkedNow(now:number):number{
 if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('Invalid clock');
 return now;
}
export interface MessageRequest {requestId:string;alias:string;expectedRevision:string;text:string;}
const secretLike=/(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{15,}|cfat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{18,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_ -]?key|client[_ -]?secret|password|access[_ -]?token)\s*[:=]\s*["'][^"'\r\n]{12,}["'])/i;
function validText(v:unknown):v is string{
 return typeof v==='string'&&v.trim().length>0&&v.length<=2000&&Buffer.byteLength(v,'utf8')<=4096&&
 !/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\uFEFF\u2028\u2029]/.test(v)&&
 !/[\p{Cf}\p{Cs}]/u.test(v)&&!secretLike.test(v);
}
export function parseMessageRequest(raw:unknown):MessageRequest{
 const r=strictRecord(raw,['requestId','alias','expectedRevision','text']);
 if(!uuid(r.requestId)||!uuid(r.alias)||!digest(r.expectedRevision)||!validText(r.text))throw Error('Invalid message request');
 return {requestId:r.requestId,alias:r.alias,expectedRevision:r.expectedRevision,text:r.text};
}
/** The public request is intentionally a flat four-string JSON object. Strict UTF-8 and
 * decoded-name duplicate rejection are essential before an eventual HTTP route. */
export function parseMessageRequestJson(bytes:Uint8Array):MessageRequest{
 if(bytes.byteLength<2||bytes.byteLength>MESSAGE_MAX_REQUEST_BYTES)throw Error('Invalid request size');
 const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 let i=0;
 const ws=()=>{while(i<source.length&&/[ \t\r\n]/.test(source[i]))i++;};
 const eat=(s:string)=>{ws();if(source[i]!==s)throw Error('Invalid JSON syntax');i++;};
 const token=()=>{
  ws();const m=source.slice(i).match(/^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/);
  if(!m)throw Error('Expected JSON string');
  i+=m[0].length;return JSON.parse(m[0]) as string;
 };
 const obj:Record<string,string>=Object.create(null);
 eat('{');ws();
 if(source[i]==='}')i++;
 else for(;;){
  const k=token();eat(':');const v=token();
  if(Object.prototype.hasOwnProperty.call(obj,k))throw Error('Duplicate JSON member');
  obj[k]=v;ws();
  if(source[i]==='}') {i++;break;}
  eat(',');
 }
 ws();if(i!==source.length)throw Error('Trailing JSON input');
 return parseMessageRequest(obj);
}
export interface OwnerProvenance {
 authority:'owner-browser'|'owner-dot';ownerRef:string;authorizationRef:string;authorizedUntil:string;
}
/** Trusted application callback, never supplied by the request. This module does
 * not verify JWTs or establish that a future Dot bridge is authorized. */
export type VerifyOwner=(authContext:unknown,request:Readonly<MessageRequest>)=>unknown;
export function parseOwnerProvenance(raw:unknown):OwnerProvenance{
 const r=strictRecord(raw,['authority','ownerRef','authorizationRef','authorizedUntil']);
 if((r.authority!=='owner-browser'&&r.authority!=='owner-dot')||!digest(r.ownerRef)||!digest(r.authorizationRef))throw Error('Owner authorization unavailable');
 return {authority:r.authority,ownerRef:r.ownerRef,authorizationRef:r.authorizationRef,authorizedUntil:instant(r.authorizedUntil)};
}
type Source='dot'|'runner'|'provider';
export interface SafeRoute {
 alias:string;revision:string;source:Source;routeBinding:string;policyRevision:string;
 messageOnly:true;noWake:true;noAdditionalSpend:true;
}
/** Application-private allowlist resolver. Binding is a keyed digest of the private
 * route identity/generation; no provider IDs are needed here. */
export type ResolveRoute=(alias:string)=>unknown;
function source(v:unknown):v is Source{return v==='dot'||v==='runner'||v==='provider';}
export function parseSafeRoute(raw:unknown):SafeRoute{
 const r=strictRecord(raw,['alias','revision','source','routeBinding','policyRevision','messageOnly','noWake','noAdditionalSpend']);
 if(!uuid(r.alias)||!digest(r.revision)||!source(r.source)||!digest(r.routeBinding)||!digest(r.policyRevision)||r.messageOnly!==true||r.noWake!==true||r.noAdditionalSpend!==true)throw Error('No safe message-only route');
 return {alias:r.alias,revision:r.revision,source:r.source,routeBinding:r.routeBinding,policyRevision:r.policyRevision,messageOnly:true,noWake:true,noAdditionalSpend:true};
}
export function freshRoute(rawRequest:unknown,snapshot:SessionObservationSnapshot,rawRoute:unknown,now:number):number{
 const request=parseMessageRequest(rawRequest),route=parseSafeRoute(rawRoute);
 checkedNow(now);
 if(snapshot.configured!==true||snapshot.available!==true||snapshot.stale!==false||!snapshot.capturedAt||!Array.isArray(snapshot.rows)||snapshot.rows.length>200)throw Error('No current observations');
 const capture=Date.parse(instant(snapshot.capturedAt));
 const rows=snapshot.rows.filter(s=>s.alias===request.alias);
 if(rows.length!==1)throw Error('Missing or duplicate session');
 const row=rows[0],last=Date.parse(instant(row.lastSeenAt));
 // Refuse future timestamps even if the read-only dashboard tolerates skew.
 if(capture>now||last>capture||now-capture>=SESSION_FRESHNESS_MS||now-last>=SESSION_FRESHNESS_MS||
 row.freshness!=='fresh'||row.state!=='running'||row.lastReportedState!=='running'||row.capabilities?.message!==true||
 row.revision!==request.expectedRevision||route.alias!==request.alias||route.revision!==request.expectedRevision||route.source!==row.source)throw Error('Session is not a fresh active message target');
 return Math.min(capture,last)+SESSION_FRESHNESS_MS;
}
export interface MessageEnvelope {
 schemaVersion:1;kind:'session-message';request:MessageRequest;owner:OwnerProvenance;source:Source;
 routeBinding:string;policyRevision:string;requestedAt:string;expiresAt:string;
}
export function makeEnvelope(rawRequest:unknown,rawOwner:unknown,snapshot:SessionObservationSnapshot,rawRoute:unknown,now:number):MessageEnvelope{
 const request=parseMessageRequest(rawRequest),owner=parseOwnerProvenance(rawOwner),route=parseSafeRoute(rawRoute);
 const cutoff=freshRoute(request,snapshot,route,now);
 const end=Math.min(now+MESSAGE_TTL_MS,cutoff,Date.parse(owner.authorizedUntil));
 if(end<=now)throw Error('Authorization or observation expired');
 return {schemaVersion:1,kind:'session-message',request,owner,source:route.source,routeBinding:route.routeBinding,policyRevision:route.policyRevision,requestedAt:new Date(now).toISOString(),expiresAt:new Date(end).toISOString()};
}
export function parseEnvelope(raw:unknown):MessageEnvelope{
 const e=strictRecord(raw,['schemaVersion','kind','request','owner','source','routeBinding','policyRevision','requestedAt','expiresAt']);
 if(e.schemaVersion!==1||e.kind!=='session-message'||!source(e.source)||!digest(e.routeBinding)||!digest(e.policyRevision))throw Error('Invalid envelope route');
 const owner=parseOwnerProvenance(e.owner),requestedAt=instant(e.requestedAt),expiresAt=instant(e.expiresAt);
 const start=Date.parse(requestedAt),end=Date.parse(expiresAt);
 if(end<=start||end-start>MESSAGE_TTL_MS||end>Date.parse(owner.authorizedUntil))throw Error('Invalid expiry');
 return {schemaVersion:1,kind:'session-message',request:parseMessageRequest(e.request),owner,source:e.source,routeBinding:e.routeBinding,policyRevision:e.policyRevision,requestedAt,expiresAt};
}
export function canonical(v:MessageEnvelope):string{return JSON.stringify(parseEnvelope(v));}
export const sha256=(v:string):string=>createHash('sha256').update(v,'utf8').digest('hex');
export const envelopeDigest=(v:MessageEnvelope):string=>sha256(canonical(v));
export interface SignedRecord<T>{payload:T;signature:string;}
export interface RecordAuthenticator {
 sign(domain:'request'|'claim'|'receipt',canonicalPayload:string):string;
 verify(domain:'request'|'claim'|'receipt',canonicalPayload:string,signature:string):boolean;
}
/** Local dedicated service key. Test keys are synthetic; never put the actual key
 * into configuration in the public repo. Not a proof of remote user consent. */
export function createLocalAuthenticator(key:Uint8Array):RecordAuthenticator{
 if(key.byteLength<32||key.byteLength>128)throw Error('Invalid local authentication key');
 const secret=Buffer.from(key);
 const sign=(domain:'request'|'claim'|'receipt',payload:string)=>createHmac('sha256',secret).update('bear.factory.session-message.v1\0'+domain+'\0'+payload,'utf8').digest('hex');
 return {sign,verify:(domain,payload,signature)=>digest(signature)&&timingSafeEqual(Buffer.from(sign(domain,payload),'hex'),Buffer.from(signature,'hex'))};
}
export function signEnvelope(e:MessageEnvelope,auth:RecordAuthenticator):SignedRecord<MessageEnvelope>{
 const payload=parseEnvelope(e);return {payload,signature:auth.sign('request',canonical(payload))};
}
export function verifyEnvelope(raw:unknown,auth:RecordAuthenticator):MessageEnvelope{
 const signed=strictRecord(raw,['payload','signature']);const p=parseEnvelope(signed.payload);
 if(!digest(signed.signature)||!auth.verify('request',canonical(p),signed.signature))throw Error('Unauthenticated request record');
 return p;
}
