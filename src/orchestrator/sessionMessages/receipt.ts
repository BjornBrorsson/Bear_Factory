import {randomUUID} from 'crypto';
import {strictRecord,digest,uuid,instant,envelopeDigest,MessageEnvelope,RecordAuthenticator,SignedRecord} from './protocol';

export interface DeliveryClaim {
 schemaVersion:1;kind:'session-message-claim';requestId:string;requestDigest:string;alias:string;
 revision:string;routeBinding:string;policyRevision:string;claimId:string;claimedAt:string;
}
export type TerminalState='expired'|'blocked'|'provider-accepted'|'delivered'|'ambiguous';
export type BlockReason='expired'|'route-unavailable'|'provider-confirmed-no-delivery'|'delivery-uncertain'|'acknowledged';
export interface TerminalReceipt {
 schemaVersion:1;kind:'session-message-receipt';requestId:string;requestDigest:string;alias:string;
 revision:string;routeBinding:string;policyRevision:string;claimId:string|null;state:TerminalState;
 reason:BlockReason;checkedAt:string;ackDigest:string|null;
}
function binding(e:MessageEnvelope){
 return {requestId:e.request.requestId,requestDigest:envelopeDigest(e),alias:e.request.alias,revision:e.request.expectedRevision,routeBinding:e.routeBinding,policyRevision:e.policyRevision};
}
export function parseClaim(raw:unknown,e:MessageEnvelope):DeliveryClaim{
 const p=strictRecord(raw,['schemaVersion','kind','requestId','requestDigest','alias','revision','routeBinding','policyRevision','claimId','claimedAt']);
 const b=binding(e);
 if(p.schemaVersion!==1||p.kind!=='session-message-claim'||Object.entries(b).some(([k,v])=>p[k]!==v)||!uuid(p.claimId))throw Error('Claim binding mismatch');
 const claimedAt=instant(p.claimedAt);
 if(Date.parse(claimedAt)<Date.parse(e.requestedAt)||Date.parse(claimedAt)>=Date.parse(e.expiresAt))throw Error('Claim outside authorized window');
 return {schemaVersion:1,kind:'session-message-claim',...b,claimId:p.claimId,claimedAt};
}
export function makeClaim(e:MessageEnvelope,now:number,auth:RecordAuthenticator):SignedRecord<DeliveryClaim>{
 const payload=parseClaim({schemaVersion:1,kind:'session-message-claim',...binding(e),claimId:randomUUID(),claimedAt:new Date(now).toISOString()},e);
 return {payload,signature:auth.sign('claim',JSON.stringify(payload))};
}
export function verifyClaim(raw:unknown,e:MessageEnvelope,auth:RecordAuthenticator):DeliveryClaim{
 const s=strictRecord(raw,['payload','signature']),p=parseClaim(s.payload,e);
 if(!digest(s.signature)||!auth.verify('claim',JSON.stringify(p),s.signature))throw Error('Unauthenticated claim');
 return p;
}
export function parseReceipt(raw:unknown,e:MessageEnvelope,claim?:DeliveryClaim):TerminalReceipt{
 const p=strictRecord(raw,['schemaVersion','kind','requestId','requestDigest','alias','revision','routeBinding','policyRevision','claimId','state','reason','checkedAt','ackDigest']);
 const b=binding(e);
 if(p.schemaVersion!==1||p.kind!=='session-message-receipt'||Object.entries(b).some(([k,v])=>p[k]!==v)||p.claimId!==(claim?.claimId??null))throw Error('Receipt route/claim mismatch');
 const checkedAt=instant(p.checkedAt),checked=Date.parse(checkedAt);
 if(checked<Date.parse(e.requestedAt)||claim&&checked<Date.parse(claim.claimedAt))throw Error('Receipt precedes request or claim');
 const state=p.state,reason=p.reason,ackDigest=p.ackDigest;
 if(state==='expired'&&!claim&&reason==='expired'&&ackDigest===null&&checked>=Date.parse(e.expiresAt))
  return {schemaVersion:1,kind:'session-message-receipt',...b,claimId:null,state,reason,checkedAt,ackDigest};
 if(state==='blocked'&&!claim&&reason==='route-unavailable'&&ackDigest===null)
  return {schemaVersion:1,kind:'session-message-receipt',...b,claimId:null,state,reason,checkedAt,ackDigest};
 if(!claim)throw Error('A provider outcome requires a durable prior claim');
 // An exact acknowledgement digest is required; the adapter must establish
 // its authority. "Provider accepted" is not equivalent to recipient read.
 if((state==='provider-accepted'||state==='delivered')&&reason==='acknowledged'&&digest(ackDigest))
  return {schemaVersion:1,kind:'session-message-receipt',...b,claimId:claim.claimId,state,reason,checkedAt,ackDigest};
 if(state==='blocked'&&reason==='provider-confirmed-no-delivery'&&digest(ackDigest))
  return {schemaVersion:1,kind:'session-message-receipt',...b,claimId:claim.claimId,state,reason,checkedAt,ackDigest};
 if(state==='ambiguous'&&reason==='delivery-uncertain'&&ackDigest===null)
  return {schemaVersion:1,kind:'session-message-receipt',...b,claimId:claim.claimId,state,reason,checkedAt,ackDigest};
 throw Error('Unsupported or unverified delivery outcome');
}
export function makeReceipt(e:MessageEnvelope,claim:DeliveryClaim|undefined,state:TerminalState,reason:BlockReason,ackDigest:string|null,now:number,auth:RecordAuthenticator):SignedRecord<TerminalReceipt>{
 const payload=parseReceipt({schemaVersion:1,kind:'session-message-receipt',...binding(e),claimId:claim?.claimId??null,state,reason,checkedAt:new Date(now).toISOString(),ackDigest},e,claim);
 return {payload,signature:auth.sign('receipt',JSON.stringify(payload))};
}
export function verifyReceipt(raw:unknown,e:MessageEnvelope,claim:DeliveryClaim|undefined,auth:RecordAuthenticator):TerminalReceipt{
 const s=strictRecord(raw,['payload','signature']),p=parseReceipt(s.payload,e,claim);
 if(!digest(s.signature)||!auth.verify('receipt',JSON.stringify(p),s.signature))throw Error('Unauthenticated receipt');
 return p;
}
