import * as crypto from 'node:crypto';
import { strictJson, record } from './safeInputs';
import type { Identity } from './config';

const MAX_JWT_BYTES=20_000, MAX_JWKS_BYTES=64*1024;
type Jwk = crypto.JsonWebKey & { kid?: string; alg?: string; use?: string };
type KeySetLoader=()=>Promise<unknown>;
function segment(text:string):Buffer {
  if(!/^[A-Za-z0-9_-]+$/.test(text))throw Error('Invalid JWT segment');
  const bytes=Buffer.from(text,'base64url');
  if(bytes.toString('base64url')!==text)throw Error('Noncanonical JWT segment');
  return bytes;
}
function instant(v:unknown):v is number {
  return typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=253402300799;
}
function exactAudience(v:unknown,audience:string):boolean {
  return v===audience||(Array.isArray(v)&&v.length===1&&v[0]===audience);
}
function expiry(claims:Record<string,unknown>,config:Identity,now:number):number|null {
  if(claims.iss!==config.issuer||!exactAudience(claims.aud,config.audience)||claims.type!=='app'||
    claims.sub!==''||claims.common_name!==config.serviceClientId||(claims.email!==undefined&&claims.email!=='')||
    !instant(claims.exp)||!instant(claims.iat)||claims.iat<config.minIssuedAt||claims.iat>now+30||
    claims.exp<=now||claims.exp<=claims.iat||claims.exp-claims.iat>config.maxTokenLifetimeSeconds||
    (claims.nbf!==undefined&&(!instant(claims.nbf)||claims.nbf>now+30||claims.nbf>=claims.exp)))return null;
  return claims.exp;
}
async function loadFromIssuer(issuer:string):Promise<unknown> {
  const response=await fetch(issuer+'/cdn-cgi/access/certs',{redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/json'}});
  if(!response.ok||!response.body)throw Error('Access keys unavailable');
  const reader=response.body.getReader(); let total=0; const chunks:Buffer[]=[];
  try {
    for(;;){const {done,value}=await reader.read();if(done)break;total+=value.length;
      if(total>MAX_JWKS_BYTES)throw Error('Access key response too large');chunks.push(Buffer.from(value));}
    return strictJson(Buffer.concat(chunks,total),MAX_JWKS_BYTES);
  } finally { await reader.cancel().catch(()=>{}); }
}
function validatedKeys(raw:unknown):Map<string,crypto.KeyObject> {
  const body=record(raw);
  if(!Array.isArray(body.keys)||body.keys.length<1||body.keys.length>8)throw Error('Invalid Access key set');
  const result=new Map<string,crypto.KeyObject>();
  for(const entry of body.keys){
    const j=record(entry) as Jwk;
    if(typeof j.kid!=='string'||!/^[A-Za-z0-9._-]{1,200}$/.test(j.kid)||result.has(j.kid)||
       j.kty!=='RSA'||typeof j.n!=='string'||typeof j.e!=='string'||(j.alg!==undefined&&j.alg!=='RS256')||(j.use!==undefined&&j.use!=='sig')||
       ['d','p','q','dp','dq','qi','oth','k'].some(k=>Object.prototype.hasOwnProperty.call(j,k)))throw Error('Invalid Access public key');
    segment(j.n);segment(j.e);
    const key=crypto.createPublicKey({key:j,format:'jwk'});
    if(key.asymmetricKeyType!=='rsa'||(key.asymmetricKeyDetails?.modulusLength??0)<2048||(key.asymmetricKeyDetails?.modulusLength??0)>4096)throw Error('Invalid Access RSA key');
    result.set(j.kid,key);
  }
  return result;
}
/** Separate service identity only. No human-owner verifier or control endpoint is used. */
export class MachineReadVerifier {
  private cache=new Map<string,crypto.KeyObject>();
  private fetchedAt=0; private lastAttempt=0; private refreshInFlight?:Promise<void>;
  constructor(private readonly identity:Identity,private readonly loadKeys?:KeySetLoader){}
  private async refresh():Promise<void> {
    if(this.refreshInFlight)return this.refreshInFlight;
    if(Date.now()-this.lastAttempt<30_000)throw Error('Access key refresh limited');
    this.lastAttempt=Date.now();
    const p=(async()=>{try{this.cache=validatedKeys(await (this.loadKeys?this.loadKeys():loadFromIssuer(this.identity.issuer)));this.fetchedAt=Date.now();}
      catch{this.cache.clear();this.fetchedAt=0;throw Error('Access key refresh failed');}})();
    this.refreshInFlight=p;try{await p;}finally{this.refreshInFlight=undefined;}
  }
  async verify(assertion:unknown):Promise<{expiresAt:number}|null> {
    try {
      if(typeof assertion!=='string'||assertion.length>MAX_JWT_BYTES)return null;
      const parts=assertion.split('.');if(parts.length!==3)return null;
      const [h,p,s]=parts;
      const header=record(strictJson(segment(h),4096)),claims=record(strictJson(segment(p),MAX_JWT_BYTES));
      if(header.alg!=='RS256'||typeof header.kid!=='string'||!/^[A-Za-z0-9._-]{1,200}$/.test(header.kid)||
         ['jku','jwk','x5u','x5c','crit','b64'].some(k=>Object.prototype.hasOwnProperty.call(header,k))||
         (header.typ!==undefined&&header.typ!=='JWT'))return null;
      if(expiry(claims,this.identity,Math.floor(Date.now()/1000))===null)return null;
      if(!this.cache.size||Date.now()-this.fetchedAt>300_000||!this.cache.has(header.kid))await this.refresh();
      const key=this.cache.get(header.kid);if(!key||!crypto.verify('RSA-SHA256',Buffer.from(h+'.'+p),key,segment(s)))return null;
      const exp=expiry(claims,this.identity,Math.floor(Date.now()/1000));return exp===null?null:{expiresAt:exp*1000};
    } catch { return null; }
  }
}
