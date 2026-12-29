import * as http from 'http';
import * as crypto from 'crypto';
import * as path from 'path';
import { FactoryAccessVerifier, FactoryControlConfig } from './factoryControl';
import { readSessionObservations, validSessionPublisherUid } from './sessionObservations';
import { createLocalAuthenticator, MESSAGE_MAX_REQUEST_BYTES, MessageRequest, OwnerProvenance, parseMessageRequestJson, ResolveRoute, uuid } from '../sessionMessages/protocol';
import { SessionMessageStore } from '../sessionMessages/store';

/** Programmatic, protected application binding only. Not a CLI or JSON option.
 * No concrete route/adapter is supplied by the open-source application. */
export interface SessionMessageHttpConfig {
 enabled:true;
 /** Separate private activation, only after the actual route/adapter is reviewed. */
 ownerComposerEnabled?:true;
 privateRoot:string;
 excludedRoots:readonly string[];
 recordKey:Uint8Array;
 ownerBindingKey:Uint8Array;
 resolveRoute:ResolveRoute;
}
interface Options {
 config?:SessionMessageHttpConfig;
 machine:boolean;
 control?:FactoryControlConfig;
 verifier?:FactoryAccessVerifier;
 observationFile?:string;
 observationUid?:number;
 protectedRoots:readonly (string|undefined)[];
}
type Send=(body:string,type:string,code?:number)=>void;
export type SessionMessageHttpHandler=(req:http.IncomingMessage,send:Send)=>Promise<void>;
const ROOT='/api/session-messages';
export function isSessionMessagePath(url:string):boolean{return url===ROOT||url.startsWith(ROOT+'/')||url.startsWith(ROOT+'?');}
const allowedMime=(s:unknown):boolean=>typeof s==='string'&&/^application\/json(?:;[ \t]*charset=utf-8)?$/i.test(s);
function headerCount(req:http.IncomingMessage,key:string):number {
 let count=0;for(let i=0;i<req.rawHeaders.length;i+=2)if(req.rawHeaders[i].toLowerCase()===key)count++;return count;
}
async function readMessage(req:http.IncomingMessage):Promise<MessageRequest>{
 const length=req.headers['content-length'];
 if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>MESSAGE_MAX_REQUEST_BYTES))throw Error('Request too large');
 const chunks:Buffer[]=[];let total=0;
 for await(const data of req){const b=Buffer.from(data);total+=b.length;if(total>MESSAGE_MAX_REQUEST_BYTES)throw Error('Request too large');chunks.push(b);}
 return parseMessageRequestJson(Buffer.concat(chunks,total));
}
function keyed(key:Buffer,domain:string,fields:unknown[]):string{return crypto.createHmac('sha256',key).update('bear.factory.owner-message-http.v1\0'+domain+'\0'+JSON.stringify(fields)).digest('hex');}
const validKey=(key:unknown):key is Uint8Array=>key instanceof Uint8Array&&key.byteLength>=32&&key.byteLength<=128;

/** Fails closed if any trusted application binding is absent/invalid. No auto
 * dispatch, provider calls, or status/control exposure through a machine route. */
export function createSessionMessageHttp(options:Options):SessionMessageHttpHandler|undefined {
 const {config,control,verifier,observationFile,observationUid}=options;
 if(options.machine||config?.enabled!==true||!control||control.serviceClientId||!verifier||!observationFile||!validSessionPublisherUid(observationUid))return undefined;
 if(!path.isAbsolute(observationFile)||path.resolve(observationFile)!==observationFile||!validKey(config.recordKey)||!validKey(config.ownerBindingKey)||Buffer.from(config.recordKey).equals(Buffer.from(config.ownerBindingKey))||!Array.isArray(config.excludedRoots)||typeof config.resolveRoute!=='function')return undefined;
 const ownerKey=Buffer.from(config.ownerBindingKey);
 // Grant is minted only after the actual verified owner JWT; no network field
 // can construct this process-local object. Bind exactly the validated request.
 const grants=new WeakMap<object,{request:string;owner:OwnerProvenance}>();
 let store:SessionMessageStore;
 try {
  const excluded=[...config.excludedRoots,...options.protectedRoots.filter((v):v is string=>typeof v==='string').map(v=>path.resolve(v)),path.dirname(observationFile)];
  store=new SessionMessageStore({privateRoot:config.privateRoot,excludedRoots:[...new Set(excluded)],
   authenticator:createLocalAuthenticator(config.recordKey),resolveRoute:config.resolveRoute,
   verifyOwner:(context,request)=>{
    if(!context||typeof context!=='object')return undefined;
    const grant=grants.get(context);grants.delete(context);
    return grant&&grant.request===JSON.stringify(request)?grant.owner:undefined;
   }});
 } catch {return undefined;}
 const ownerRef=(subject:string)=>keyed(ownerKey,'owner',[control.issuer,control.audience,subject]);
 return async(req,send)=>{
  const url=req.url||'';
  const statusId=url.startsWith(ROOT+'/')?url.slice(ROOT.length+1):undefined;
  if(url!==ROOT&&!uuid(statusId))return send('Not found','text/plain',404);
  if(req.method!==(url===ROOT?'POST':'GET'))return send('Method not allowed','text/plain',405);
  if(headerCount(req,'origin')>1||headerCount(req,'cf-access-jwt-assertion')!==1||
     req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin'||
     (url===ROOT?req.headers.origin!==control.origin:req.headers.origin!==undefined&&req.headers.origin!==control.origin))return send('Origin or authentication refused','text/plain',403);
  const assertion=req.headers['cf-access-jwt-assertion'];
  if(url===ROOT&&(headerCount(req,'content-type')!==1||!allowedMime(req.headers['content-type'])||req.headers['content-encoding']!==undefined))return send('Content type refused','text/plain',415);
  // Verify before accepting a request body. Reverify after slow body reads
  // so an expired authentication window cannot authorize an intake.
  const firstOwner=await verifier.verifiedMessageOwner(assertion);
  if(!firstOwner)return send('Owner authentication required','text/plain',401);
  if(statusId!==undefined){
   try{const status=store.getBrowserOwnerStatus(statusId,ownerRef(firstOwner.subject));
    return status?send(JSON.stringify(status),'application/json'):send('Not found','text/plain',404);
   }catch{return send('Message status unavailable','text/plain',503);}
  }
  let request:MessageRequest;
  try{request=await readMessage(req);}catch{return send('Invalid message request','text/plain',400);}
  const verified=await verifier.verifiedMessageOwner(assertion);
  if(!verified||verified.subject!==firstOwner.subject||verified.expiresAt!==firstOwner.expiresAt)return send('Owner authentication required','text/plain',401);
  const grant={};
  grants.set(grant,{request:JSON.stringify(request),owner:{authority:'owner-browser',ownerRef:ownerRef(verified.subject),
   authorizationRef:keyed(ownerKey,'authorization',[assertion,request]),authorizedUntil:new Date(verified.expiresAt).toISOString()}});
  try{
   const snapshot=readSessionObservations(observationFile,observationUid);
   // Store revalidates exact alias/revision/freshness and separately attested
   // route binding before a new immutable request is queued. No delivery.
   return send(JSON.stringify(store.intake(request,grant,snapshot)),'application/json',202);
  }catch{return send('Message unavailable, stale or conflicting; refresh without automatic retry','text/plain',409);}
  finally{grants.delete(grant);}
 };
}
