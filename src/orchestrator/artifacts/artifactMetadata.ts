import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

/** Metadata only. No storage provider, transfer, link generation or executable artifact. */
export const MAX_METADATA_BYTES=16*1024;
export const MAX_ARTIFACT_BYTES=64*1024*1024*1024;
export const MAX_FRESH_MS=60*60*1000;
const DAY=24*MAX_FRESH_MS;
const MAX_DELIVERY_MS=7*DAY;
const MAX_RETENTION_MS=30*DAY;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX64=/^[a-f0-9]{64}$/;
export function isArtifactId(x:unknown):x is string{return typeof x==='string'&&UUID.test(x);}
function digest(x:unknown):x is string{return typeof x==='string'&&HEX64.test(x);}
function exact(x:unknown,keys:readonly string[]):Record<string,unknown>{
 if(!x||typeof x!=='object'||Array.isArray(x)||![Object.prototype,null].includes(Object.getPrototypeOf(x)))throw Error('Invalid artifact object');
 const obj=x as Record<string,unknown>,own=Reflect.ownKeys(obj);
 if(own.length!==keys.length||keys.some(k=>!Object.prototype.hasOwnProperty.call(obj,k))||own.some(k=>typeof k!=='string'||!keys.includes(k)||!Object.getOwnPropertyDescriptor(obj,k)?.enumerable||!Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(obj,k),'value')))throw Error('Unexpected artifact field');
 return obj;
}
function instant(x:unknown):string{
 if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)||!Number.isFinite(Date.parse(x))||new Date(Date.parse(x)).toISOString()!==x)throw Error('Invalid artifact timestamp');
 return x;
}
function clock(now:number){if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('Invalid artifact clock');}
const platforms=['windows-x64','windows-arm64','linux-x64','linux-arm64','macos-arm64','macos-x64','macos-universal','android-arm64','android-universal','web'] as const;
export type ArtifactPlatform=typeof platforms[number];
export type ArtifactBackend='private-drive'|'vpn-local';
export interface ArtifactIdentity {
 artifactId:string;requestId:string;repositoryId:string;revision:string;
 platform:ArtifactPlatform;filename:string;bytes:number;sha256:string;
 backend:ArtifactBackend;objectRef:string;
}
export interface ArtifactReceipt {
 schemaVersion:1;kind:'verified-test-build-metadata';identity:ArtifactIdentity;
 exportReceiptRef:string;testReceiptRef:string;publisherRef:string;authorizationRef:string;
 exportedAt:string;testedAt:string;availabilityCheckedAt:string;registeredAt:string;
 expiresAt:string;retainUntil:string;
}
const allowedSuffix=/\.(?:zip|tar\.gz|tgz|apk|aab|dmg|appimage)$/i;
const secretLike=/(?:github_pat_|gh[pousr]_|cfat_|sk-[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,}|password|secret|access[_-]?token)/i;
function parseIdentity(raw:unknown):ArtifactIdentity{
 const x=exact(raw,['artifactId','requestId','repositoryId','revision','platform','filename','bytes','sha256','backend','objectRef']);
 if(!isArtifactId(x.artifactId)||!isArtifactId(x.requestId)||x.artifactId===x.requestId||typeof x.repositoryId!=='string'||!(/^[1-9][0-9]{0,19}$/).test(x.repositoryId)||typeof x.revision!=='string'||!(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).test(x.revision)||/^0+$/.test(x.revision)||
 typeof x.platform!=='string'||!platforms.includes(x.platform as ArtifactPlatform)||typeof x.filename!=='string'||!(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/).test(x.filename)||x.filename.includes('..')||!allowedSuffix.test(x.filename)||secretLike.test(x.filename)||typeof x.bytes!=='number'||!Number.isSafeInteger(x.bytes)||x.bytes<=0||x.bytes>MAX_ARTIFACT_BYTES||!digest(x.sha256)||/^0+$/.test(x.sha256)||
 (x.backend!=='private-drive'&&x.backend!=='vpn-local')||!isArtifactId(x.objectRef)||x.objectRef===x.artifactId||x.objectRef===x.requestId)throw Error('Invalid artifact identity');
 return {artifactId:x.artifactId,requestId:x.requestId,repositoryId:x.repositoryId,revision:x.revision,platform:x.platform as ArtifactPlatform,filename:x.filename,bytes:x.bytes,sha256:x.sha256,backend:x.backend,objectRef:x.objectRef};
}
/** Canonical strict schema: no arbitrary extra fields, URLs, paths or access tokens. */
export function parseArtifactReceipt(raw:unknown):ArtifactReceipt{
 const x=exact(raw,['schemaVersion','kind','identity','exportReceiptRef','testReceiptRef','publisherRef','authorizationRef','exportedAt','testedAt','availabilityCheckedAt','registeredAt','expiresAt','retainUntil']);
 if(x.schemaVersion!==1||x.kind!=='verified-test-build-metadata'||!digest(x.exportReceiptRef)||!digest(x.testReceiptRef)||x.exportReceiptRef===x.testReceiptRef||!digest(x.publisherRef)||!digest(x.authorizationRef))throw Error('Invalid artifact receipt');
 const exportedAt=instant(x.exportedAt),testedAt=instant(x.testedAt),availabilityCheckedAt=instant(x.availabilityCheckedAt),registeredAt=instant(x.registeredAt),expiresAt=instant(x.expiresAt),retainUntil=instant(x.retainUntil);
 const [e,t,a,r,exp,ret]=[exportedAt,testedAt,availabilityCheckedAt,registeredAt,expiresAt,retainUntil].map(v=>Date.parse(v));
 // Authoritative export/test proof must precede observed object availability and publication.
 if(e>t||t>a||a>r||r-a>MAX_FRESH_MS||exp<=r||exp-r>MAX_DELIVERY_MS||ret<exp||ret-r>MAX_RETENTION_MS)throw Error('Invalid artifact lifecycle');
 return {schemaVersion:1,kind:'verified-test-build-metadata',identity:parseIdentity(x.identity),exportReceiptRef:x.exportReceiptRef,testReceiptRef:x.testReceiptRef,publisherRef:x.publisherRef,authorizationRef:x.authorizationRef,exportedAt,testedAt,availabilityCheckedAt,registeredAt,expiresAt,retainUntil};
}
export function canonicalReceipt(r:ArtifactReceipt):string{return JSON.stringify(parseArtifactReceipt(r));}
export function identityBinding(x:ArtifactIdentity):string{return createHash('sha256').update('bear.factory.artifact.identity.v1\0'+JSON.stringify(parseIdentity(x)),'utf8').digest('hex');}
export interface SignedArtifactReceipt {payload:ArtifactReceipt;signature:string;}
export interface ArtifactAuthenticator {verify(canonicalPayload:string,signature:string):boolean;}
/** Broker-only signing seam; the key is never a user/publisher credential or proof of a real build. */
export function createLocalArtifactAuthenticator(key:Uint8Array):ArtifactAuthenticator & {sign(canonicalPayload:string):string}{
 if(key.byteLength<32||key.byteLength>128)throw Error('Invalid artifact metadata key');
 const copy=Buffer.from(key);
 const sign=(payload:string)=>createHmac('sha256',copy).update('bear.factory.artifact.metadata.v1\0'+payload,'utf8').digest('hex');
 return {sign,verify:(payload,signature)=>digest(signature)&&timingSafeEqual(Buffer.from(sign(payload),'hex'),Buffer.from(signature,'hex'))};
}
/** Application must validate protected, independently produced evidence for this exact
 * identity, receipt references and publisher grant. The prototype cannot establish this. */
export type VerifyArtifactEvidence=(receipt:Readonly<ArtifactReceipt>)=>unknown;
export interface VerifiedEvidence {
 identityBinding:string;exportReceiptRef:string;testReceiptRef:string;publisherRef:string;authorizationRef:string;
 exportProducerRef:string;testReviewerRef:string;exportedAt:string;testedAt:string;availabilityCheckedAt:string;
 exportSucceeded:true;testsPassed:true;independentReviewVerified:true;privateObjectVerified:true;publisherAuthorized:true;
}
function validateEvidence(raw:unknown,r:ArtifactReceipt){
 const e=exact(raw,['identityBinding','exportReceiptRef','testReceiptRef','publisherRef','authorizationRef','exportProducerRef','testReviewerRef','exportedAt','testedAt','availabilityCheckedAt','exportSucceeded','testsPassed','independentReviewVerified','privateObjectVerified','publisherAuthorized']);
 if(e.identityBinding!==identityBinding(r.identity)||e.exportReceiptRef!==r.exportReceiptRef||e.testReceiptRef!==r.testReceiptRef||e.publisherRef!==r.publisherRef||e.authorizationRef!==r.authorizationRef||e.exportedAt!==r.exportedAt||e.testedAt!==r.testedAt||e.availabilityCheckedAt!==r.availabilityCheckedAt||
 !digest(e.exportProducerRef)||!digest(e.testReviewerRef)||e.exportProducerRef===e.testReviewerRef||e.exportSucceeded!==true||e.testsPassed!==true||e.independentReviewVerified!==true||e.privateObjectVerified!==true||e.publisherAuthorized!==true)throw Error('Artifact evidence not independently verified');
}
export function verifyArtifactReceipt(raw:unknown,auth:ArtifactAuthenticator,verifyEvidence:VerifyArtifactEvidence,now:number):{receipt:ArtifactReceipt;status:ArtifactStatus}{
 clock(now);
 const signed=exact(raw,['payload','signature']),r=parseArtifactReceipt(signed.payload);
 if(!digest(signed.signature)||!auth.verify(canonicalReceipt(r),signed.signature)||Date.parse(r.registeredAt)>now)throw Error('Unauthenticated or future artifact metadata');
 Object.freeze(r.identity);Object.freeze(r);
 validateEvidence(verifyEvidence(r),r);
 return {receipt:r,status:statusOf(r,now)};
}
export type ArtifactState='verified-metadata'|'stale-metadata'|'expired'|'retention-ended';
export interface ArtifactStatus {
 artifactId:string;requestId:string;repositoryId:string;revision:string;platform:ArtifactPlatform;
 filename:string;bytes:number;sha256:string;state:ArtifactState;
 availabilityCheckedAt:string;expiresAt:string;retainUntil:string;
 /** This candidate cannot offer a download or assert that the object is still present. */
 downloadable:false;
}
function statusOf(r:ArtifactReceipt,now:number):ArtifactStatus{
 clock(now);r=parseArtifactReceipt(r);
 if(Date.parse(r.registeredAt)>now)throw Error('Future artifact metadata');
 const state:ArtifactState=now>=Date.parse(r.retainUntil)?'retention-ended':now>=Date.parse(r.expiresAt)?'expired':now-Date.parse(r.availabilityCheckedAt)>=MAX_FRESH_MS?'stale-metadata':'verified-metadata';
 const {artifactId,requestId,repositoryId,revision,platform,filename,bytes,sha256}=r.identity;
 return {artifactId,requestId,repositoryId,revision,platform,filename,bytes,sha256,state,availabilityCheckedAt:r.availabilityCheckedAt,expiresAt:r.expiresAt,retainUntil:r.retainUntil,downloadable:false};
}
