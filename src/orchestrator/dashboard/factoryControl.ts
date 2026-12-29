import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as http from 'http';

export interface FactoryControlConfig {
  issuer: string;
  audience: string;
  ownerEmail: string;
  serviceClientId?:string;
  origin: string;
  minIssuedAt: number;
  inboxRoot: string;
}
interface DraftInput {
  requestId: string;
  project: string;
  title: string;
  description: string;
  priority: string;
  acceptance: string[];
}
export interface FactoryDraft extends DraftInput {
  id: string;
  state: 'draft' | 'archived';
  createdAt: string;
  markdown: string;
}
const isUuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
function text(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) throw new Error('Invalid ticket field');
  return value.trim();
}
function inline(value: string): string { return value.replace(/[\r\n|]/g, ' '); }
export function readControlConfig(file: string): FactoryControlConfig {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as FactoryControlConfig;
  const issuer = new URL(raw.issuer), origin = new URL(raw.origin);
  if (issuer.protocol !== 'https:' || !/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(issuer.hostname) || issuer.pathname !== '/' ||
      origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password ||
      typeof raw.audience !== 'string' || !raw.audience || !raw.ownerEmail?.includes('@') || !Number.isSafeInteger(raw.minIssuedAt) ||
      !path.isAbsolute(raw.inboxRoot)) throw new Error('Invalid Factory control configuration');
  return { ...raw, serviceClientId:undefined, issuer: issuer.origin, origin: origin.origin };
}
/** Machine identity has a separate audience and exact Cloudflare service-token Client ID. */
export function readMachineControlConfig(file:string):FactoryControlConfig {
 const raw=JSON.parse(fs.readFileSync(file,'utf8')) as FactoryControlConfig;
 const issuer=new URL(raw.issuer),origin=new URL(raw.origin);
 if(issuer.protocol!=='https:'||!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(issuer.hostname)||issuer.pathname!=='/'||origin.protocol!=='https:'||origin.pathname!=='/'||typeof raw.audience!=='string'||!raw.audience||typeof raw.serviceClientId!=='string'||!/^[-a-zA-Z0-9.]+\.access$/.test(raw.serviceClientId)||!Number.isSafeInteger(raw.minIssuedAt)||!path.isAbsolute(raw.inboxRoot))throw new Error('Invalid machine control configuration');
 return {...raw,issuer:issuer.origin,origin:origin.origin,ownerEmail:''};
}
type JsonWebKeyRecord = crypto.JsonWebKey & { kid?: string; alg?: string };
export type KeyFetcher = () => Promise<JsonWebKeyRecord[]>;

/** Verify the Access assertion in the application, not just at the tunnel edge. */
export class FactoryAccessVerifier {
  private keys: JsonWebKeyRecord[] = [];
  private fetchedAt = 0;
  constructor(private readonly config: FactoryControlConfig, private readonly loadKeys?: KeyFetcher) {}
  private async refresh(): Promise<void> {
    let keys: JsonWebKeyRecord[];
    if (this.loadKeys) keys = await this.loadKeys();
    else {
      const response = await fetch(this.config.issuer + '/cdn-cgi/access/certs', { redirect:'error', signal:AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('Access keys unavailable');
      const body = await response.json() as { keys: JsonWebKeyRecord[] };
      keys = body.keys;
    }
    if (!Array.isArray(keys) || !keys.length) throw new Error('Access keys unavailable');
    this.keys = keys; this.fetchedAt = Date.now();
  }
  private async verifiedClaims(assertion: unknown, now: number): Promise<Record<string,unknown>|null> {
    try {
      if (typeof assertion !== 'string' || assertion.length > 20000) return null;
      const parts = assertion.split('.');
      if (parts.length !== 3) return null;
      const [encodedHeader, encodedPayload, signature] = parts;
      const header = JSON.parse(Buffer.from(encodedHeader,'base64url').toString('utf8'));
      const claims = JSON.parse(Buffer.from(encodedPayload,'base64url').toString('utf8'));
      if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
      if (claims.iss !== this.config.issuer || !(claims.aud===this.config.audience||(Array.isArray(claims.aud)&&claims.aud.includes(this.config.audience))) ||
          (this.config.serviceClientId ? claims.common_name!==this.config.serviceClientId||claims.sub!==''||claims.type!=='app'||!!claims.email : typeof claims.email !== 'string' || claims.email.toLowerCase() !== this.config.ownerEmail.toLowerCase()) ||
          !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
          !Number.isSafeInteger(claims.iat) || claims.iat < this.config.minIssuedAt || claims.iat > now + 30 ||
          (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now + 30))) return null;
      if (!this.keys.length || Date.now()-this.fetchedAt > 5*60*1000 || !this.keys.some(k=>k.kid===header.kid)) await this.refresh();
      const jwk = this.keys.find(k=>k.kid===header.kid && k.kty==='RSA');
      if (!jwk) return null;
      const key = crypto.createPublicKey({key:jwk,format:'jwk'});
      return crypto.verify('RSA-SHA256',Buffer.from(encodedHeader+'.'+encodedPayload),key,Buffer.from(signature,'base64url')) ? claims : null;
    } catch { return null; }
  }
  async authorized(assertion: unknown, now = Math.floor(Date.now()/1000)): Promise<boolean> {
    return (await this.verifiedClaims(assertion,now))!==null;
  }
  /** Separate, real-clock owner-identifying proof for session-message intake.
   * Never accepts the machine verifier or a service-token subject. */
  async verifiedMessageOwner(assertion:unknown):Promise<{subject:string;expiresAt:number}|null>{
    if(this.config.serviceClientId)return null;
    const claims=await this.verifiedClaims(assertion,Math.floor(Date.now()/1000));
    if(!claims||typeof claims.sub!=='string'||!claims.sub.trim()||claims.sub.length>256||
       claims.common_name!==undefined&&claims.common_name!==''||typeof claims.exp!=='number'||claims.exp<=Math.floor(Date.now()/1000))return null;
    const expiresAt=claims.exp*1000;
    if(!Number.isSafeInteger(expiresAt)||expiresAt>253402300799999)return null;
    return {subject:claims.sub,expiresAt};
  }

}

export class FactoryDraftStore {
  constructor(private readonly root: string) {}
  private file(id: string): string { if(!isUuid(id)) throw new Error('Invalid draft id'); return path.join(this.root,'draft-'+id+'.json'); }
  list(): FactoryDraft[] {
    if(!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root,{withFileTypes:true}).filter(e=>e.isFile() && /^draft-[a-f0-9-]{36}\.json$/i.test(e.name))
      .map(e=>JSON.parse(fs.readFileSync(path.join(this.root,e.name),'utf8')) as FactoryDraft)
      .sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  create(raw: any, approvedProjects: string[]): FactoryDraft {
    if(!isUuid(raw?.requestId)) throw new Error('Invalid request ID');
    const project=text(raw.project,1,200);
    if(!approvedProjects.includes(project)) throw new Error('Unknown or unregistered project');
    const title=text(raw.title,1,140),description=text(raw.description,1,4000),priority=text(raw.priority,1,20);
    if(!['Low','Normal','High','Critical'].includes(priority)) throw new Error('Invalid priority');
    if(!Array.isArray(raw.acceptance)||raw.acceptance.length<1||raw.acceptance.length>20) throw new Error('Acceptance criteria required');
    const acceptance: string[]=raw.acceptance.map((c:unknown)=>text(c,1,300));
    fs.mkdirSync(this.root,{recursive:true,mode:0o700});
    const id=raw.requestId.toLowerCase(), file=this.file(id);
    const input={requestId:id,project,title,description,priority,acceptance};
    if(fs.existsSync(file)) {
      const prior=JSON.parse(fs.readFileSync(file,'utf8')) as FactoryDraft;
      if(prior.project!==project||prior.title!==title||prior.description!==description||prior.priority!==priority||JSON.stringify(prior.acceptance)!==JSON.stringify(acceptance)) throw new Error('Idempotency key already used');
      return prior;
    }
    const markdown=['# '+inline(title),'','| Field | Value |','|---|---|','| **Priority** | '+priority+' |','| **Status** | Backlog |','','## Summary',description,'','## Acceptance Criteria',...acceptance.map(c=>'- [ ] '+inline(c)),''].join('\n');
    const draft:FactoryDraft={...input,id,state:'draft',createdAt:new Date().toISOString(),markdown};
    fs.writeFileSync(file,JSON.stringify(draft,null,2),{flag:'wx',mode:0o600,encoding:'utf8'});
    return draft;
  }
  archive(id:string):FactoryDraft {
    const file=this.file(id);
    const draft=JSON.parse(fs.readFileSync(file,'utf8')) as FactoryDraft;
    if(draft.state==='archived') return draft;
    draft.state='archived';
    const tmp=file+'.tmp-'+process.pid;
    fs.writeFileSync(tmp,JSON.stringify(draft,null,2),{flag:'wx',mode:0o600,encoding:'utf8'});
    fs.renameSync(tmp,file);
    return draft;
  }
}
export async function readControlJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[]=[];let total=0;
  for await (const chunk of req) {
    const buffer=Buffer.from(chunk); total+=buffer.length;
    if(total>32768) throw new Error('Request too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
