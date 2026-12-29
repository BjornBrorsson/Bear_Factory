import * as fs from 'node:fs';
import * as path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {parseSessionObservations,validSessionPublisherUid,SessionObservationSnapshot} from '../dashboard/sessionObservations';

/** Read-only, inactive integration seam. The host must supply an authenticated,
 * repository-scoped adapter; there are no credentials, URLs, network/provider
 * calls, CLI registration, or write-to-mailbox operations in this module. */
export interface ObservationMailboxAdapter {
 repository(repository:string,signal:AbortSignal):Promise<unknown>;
 branch(repository:string,branch:string,signal:AbortSignal):Promise<unknown>;
 /** Independently read the exact commit object/root tree and traverse each
  * direct tree entry. Contents GET alone may dereference a symlink. */
 treeEntry(repository:string,repositoryId:number,filePath:string,commitRef:string,signal:AbortSignal):Promise<unknown>;
 /** Independently prove publisher-specific ACL/history or signature with a
  * configured trust anchor, never from untrusted snapshot JSON. */
 publisherProvenance(request:Readonly<PublisherProvenanceRequest>,signal:AbortSignal):Promise<unknown>;
 /** Bind the response to the actual authenticated request at the immutable
  * commit ref. repositoryId/repository/ref are adapter-verified request context,
  * not fields read from the untrusted file body. contents is the API response. */
 file(repository:string,repositoryId:number,filePath:string,commitRef:string,signal:AbortSignal):Promise<unknown>;
}
export type PublisherProvenanceMethod='protected-publisher-branch'|'signed-snapshot';
export interface PublisherProvenanceRequest {
 repositoryId:number;repository:string;branch:string;ref:string;path:string;blobSha:string;contentSha256:string;
 method:PublisherProvenanceMethod;authorityRef:string;
}
export interface ObservationMailboxConfig {
 repository:string; repositoryId:number; defaultBranch:string; mailboxPath:string;
 outputFile:string; publisherUid:number; readerGid:number; excludedRoots:readonly string[];
 publisherProvenanceMethod:PublisherProvenanceMethod; publisherAuthorityRef:string;
}
export type ObservationMailboxResult =
 | {state:'published'|'unchanged';capturedAt:string;stale:boolean;rowCount:number}
 | {state:'refused';reason:'invalid-configuration'|'mailbox-unavailable-or-invalid'|'local-protection-or-rollback'};

const MAX_BYTES=192*1024;
const MAX_REQUEST_MS=15_000;
const HEX_OBJECT=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_PART=/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
function exact(value:unknown,keys:readonly string[]):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('Invalid object');
 const obj=value as Record<string,unknown>,own=Reflect.ownKeys(obj);
 if(own.length!==keys.length||keys.some(k=>!Object.prototype.hasOwnProperty.call(obj,k))||own.some(k=>typeof k!=='string'||!keys.includes(k)||!Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(obj,k),'value')))throw Error('Unexpected field');
 return obj;
}
function record(value:unknown):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid mailbox response');
 return value as Record<string,unknown>;
}
function positive(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>0;}
function gitId(value:unknown):value is string{return typeof value==='string'&&HEX_OBJECT.test(value)&&!/^0+$/.test(value);}
function absolute(value:unknown):value is string{return typeof value==='string'&&path.isAbsolute(value)&&path.resolve(value)===value&&value!==path.parse(value).root&&!value.includes('\0');}
function inside(root:string,candidate:string):boolean{
 const rel=path.relative(root,candidate);
 return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));
}
function canonicalExistingAncestors(value:string):boolean{
 let cursor=value;
 for(;;){
  if(fs.existsSync(cursor))return fs.realpathSync(cursor)===cursor;
  // A dangling symlink must not be mistaken for an absent ordinary path.
  try{fs.lstatSync(cursor);return false;}catch(e){if(!missing(e))return false;}
  const parent=path.dirname(cursor);if(parent===cursor)return false;cursor=parent;
 }
}
function safeRef(value:unknown):value is string{
 return typeof value==='string'&&value.length<=120&&!value.includes('..')&&!value.includes('@{')&&
 value.split('/').every(part=>SAFE_PART.test(part)&&!part.endsWith('.lock')&&!part.endsWith('.'));
}
function safeMailboxPath(value:unknown):value is string{
 return typeof value==='string'&&value.length<=240&&value.endsWith('.json')&&value.split('/').length<=8&&value.split('/').every(part=>SAFE_PART.test(part)&&!part.includes('..'));
}
function config(input:unknown):ObservationMailboxConfig{
 const c=exact(input,['repository','repositoryId','defaultBranch','mailboxPath','outputFile','publisherUid','readerGid','excludedRoots','publisherProvenanceMethod','publisherAuthorityRef']);
 if(process.platform!=='linux'||typeof process.getuid!=='function'||!fs.constants.O_NOFOLLOW||!fs.constants.O_DIRECTORY||
 !validSessionPublisherUid(c.publisherUid)||c.publisherUid!==process.getuid()||!validSessionPublisherUid(c.readerGid)||
 (c.publisherProvenanceMethod!=='protected-publisher-branch'&&c.publisherProvenanceMethod!=='signed-snapshot')||!gitId(c.publisherAuthorityRef)||c.publisherAuthorityRef.length!==64||
 typeof c.repository!=='string'||c.repository.length>180||c.repository.split('/').length!==2||!c.repository.split('/').every(part=>SAFE_PART.test(part)&&!part.includes('..'))||
 !positive(c.repositoryId)||!safeRef(c.defaultBranch)||!safeMailboxPath(c.mailboxPath)||!absolute(c.outputFile)||
 !safeMailboxPath(path.basename(c.outputFile))||!Array.isArray(c.excludedRoots)||c.excludedRoots.length>100||!c.excludedRoots.every(absolute))throw Error('Invalid protected mailbox configuration');
 const parent=path.dirname(c.outputFile);
 // A dedicated observation directory must not overlap any other known lane,
 // repository, credential/snapshot directory, or public web root.
 if(c.excludedRoots.some(root=>!canonicalExistingAncestors(root)||inside(root,parent)||inside(parent,root)))throw Error('Overlapping mailbox output');
 return {repository:c.repository,repositoryId:c.repositoryId,defaultBranch:c.defaultBranch,mailboxPath:c.mailboxPath,
 outputFile:c.outputFile,publisherUid:c.publisherUid,readerGid:c.readerGid,excludedRoots:[...c.excludedRoots],
 publisherProvenanceMethod:c.publisherProvenanceMethod,publisherAuthorityRef:c.publisherAuthorityRef};
}
function nowCheck(now:number):number{
 if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('Invalid trusted clock');
 return now;
}
async function bounded<T>(run:(signal:AbortSignal)=>Promise<T>):Promise<T>{
 const controller=new AbortController();
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  return await Promise.race([Promise.resolve().then(()=>run(controller.signal)),
   new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('Mailbox read timed out'));},MAX_REQUEST_MS);})]);
 }finally{if(timer!==undefined)clearTimeout(timer);}
}
function checkRepository(raw:unknown,c:ObservationMailboxConfig):void{
 const r=record(raw);
 if(r.id!==c.repositoryId||r.full_name!==c.repository||r.private!==true||r.visibility!=='private'||r.default_branch!==c.defaultBranch||r.archived!==false||r.disabled!==false)throw Error('Mailbox identity mismatch');
}
function branchIdentity(raw:unknown,c:ObservationMailboxConfig):{head:string;rootTreeSha:string}{
 const b=record(raw),commit=record(b.commit),tree=record(record(commit.commit).tree);
 if(b.name!==c.defaultBranch||!gitId(commit.sha)||!gitId(tree.sha)||tree.sha.length!==commit.sha.length)throw Error('Mailbox branch mismatch');
 return {head:commit.sha,rootTreeSha:tree.sha};
}
function treeBlob(raw:unknown,c:ObservationMailboxConfig,head:string,expectedRootTree:string):string{
 const proof=exact(raw,['repositoryId','repository','ref','path','rootTreeSha','entries']);
 if(proof.repositoryId!==c.repositoryId||proof.repository!==c.repository||proof.ref!==head||proof.path!==c.mailboxPath||
 !gitId(proof.rootTreeSha)||proof.rootTreeSha!==expectedRootTree||!Array.isArray(proof.entries))throw Error('Invalid immutable tree proof');
 const parts=c.mailboxPath.split('/');
 if(proof.entries.length!==parts.length)throw Error('Missing or ambiguous tree path');
 let leaf='';
 for(let i=0;i<parts.length;i++){
  const entry=exact(proof.entries[i],['path','mode','type','sha']);
  const expected=parts.slice(0,i+1).join('/'),last=i===parts.length-1;
  if(entry.path!==expected||entry.type!==(last?'blob':'tree')||entry.mode!==(last?'100644':'040000')||
   !gitId(entry.sha)||entry.sha.length!==head.length)throw Error('Unsafe or ambiguous immutable tree entry');
  if(last)leaf=entry.sha;
 }
 return leaf;
}
function provePublisher(raw:unknown,expected:PublisherProvenanceRequest):void{
 const p=exact(raw,[...Object.keys(expected),'verified']);
 if(p.verified!==true||Object.entries(expected).some(([key,value])=>p[key]!==value))throw Error('Independent publisher proof unavailable');
}
function blobBytes(raw:unknown,c:ObservationMailboxConfig,head:string,expectedBlob:string):Buffer{
 const binding=exact(raw,['repositoryId','repository','ref','contents']);
 if(binding.repositoryId!==c.repositoryId||binding.repository!==c.repository||binding.ref!==head)throw Error('Mailbox read was not bound to exact revision');
 const f=record(binding.contents);
 if(f.type!=='file'||f.path!==c.mailboxPath||f.name!==path.posix.basename(c.mailboxPath)||!gitId(f.sha)||f.sha.length!==head.length||f.sha!==expectedBlob||
 f.encoding!=='base64'||!positive(f.size)||f.size>MAX_BYTES||typeof f.content!=='string'||f.content.length>MAX_BYTES*2)throw Error('Invalid mailbox blob metadata');
 const compact=f.content.replace(/[\r\n]/g,'');
 if(!/^[A-Za-z0-9+/]+={0,2}$/.test(compact))throw Error('Invalid mailbox base64');
 const data=Buffer.from(compact,'base64');
 if(data.length!==f.size||data.toString('base64')!==compact||
 createHash(f.sha.length===64?'sha256':'sha1').update('blob '+data.length+'\0').update(data).digest('hex')!==f.sha)throw Error('Mailbox blob integrity mismatch');
 return data;
}
/** Strict JSON decoder for bounded nested observation schema. JSON.parse alone
 * silently overwrites duplicate members; reject decoded duplicates at each depth. */
function strictJson(bytes:Buffer):unknown{
 if(bytes.length<2||bytes.length>MAX_BYTES)throw Error('Observation byte limit');
 const source=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 let i=0;
 const ws=()=>{while(i<source.length&&/[ \t\r\n]/.test(source[i]))i++;};
 const eat=(ch:string)=>{ws();if(source[i]!==ch)throw Error('Invalid JSON syntax');i++;};
 const str=():string=>{
  ws();const m=source.slice(i).match(/^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/);
  if(!m)throw Error('Invalid JSON string');
  i+=m[0].length;return JSON.parse(m[0]) as string;
 };
 const value=(depth:number):unknown=>{
  if(depth>8)throw Error('Observation nesting limit');
  ws();const ch=source[i];
  if(ch==='"')return str();
  if(ch==='{'){
   i++;const out:Record<string,unknown>=Object.create(null);ws();
   if(source[i]==='}'){i++;return out;}
   for(;;){
    const key=str();if(Object.prototype.hasOwnProperty.call(out,key))throw Error('Duplicate JSON member');
    eat(':');out[key]=value(depth+1);ws();
    if(source[i]==='}'){i++;return out;}
    eat(',');
   }
  }
  if(ch==='['){
   i++;const out:unknown[]=[];ws();
   if(source[i]===']'){i++;return out;}
   for(;;){
    // Legitimate observation arrays have at most 200 elements. Bound the raw
    // parser before allocating a much larger invalid structure.
    if(out.length>=200)throw Error('Observation array limit');
    out.push(value(depth+1));ws();
    if(source[i]===']'){i++;return out;}
    eat(',');
   }
  }
  for(const [literal,parsed] of [['true',true],['false',false],['null',null]] as const)if(source.startsWith(literal,i)){i+=literal.length;return parsed;}
  const number=source.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
  if(!number)throw Error('Invalid JSON value');
  i+=number[0].length;const n=Number(number[0]);if(!Number.isFinite(n))throw Error('Invalid JSON number');return n;
 };
 const parsed=value(0);ws();if(i!==source.length)throw Error('Trailing JSON input');return parsed;
}
interface Validated {
 snapshot:SessionObservationSnapshot; rows:Map<string,{last:number;identity:string}>;
}
function validated(bytes:Buffer,now:number):Validated{
 const raw=record(strictJson(bytes)),snapshot=parseSessionObservations(raw,now);
 // Phase1 tolerates mild clock skew for direct local reporting; the mailbox
 // never makes a future remote observation look current.
 if(!snapshot.capturedAt||Date.parse(snapshot.capturedAt)>now)throw Error('Future mailbox observation');
 const rows=new Map<string,{last:number;identity:string}>();
 for(const entry of raw.observations as unknown[]){
  const r=record(entry),caps=record(r.capabilities),id=r.alias as string;
  // Compare validated original values rather than UI-derived unknown/stale caps.
  rows.set(id,{last:Date.parse(r.lastSeenAt as string),identity:JSON.stringify([r.alias,r.revision,r.source,r.state,r.lastSeenAt,
   caps.view,caps.message,caps.pause,caps.resume,r.project??null,r.ticket??null])});
 }
 return {snapshot,rows};
}
function monotonic(prior:Validated,next:Validated):void{
 const before=Date.parse(prior.snapshot.capturedAt!),after=Date.parse(next.snapshot.capturedAt!);
 if(after<=before)throw Error('Observation rollback or conflict');
 for(const [alias,row] of next.rows){
  const old=prior.rows.get(alias);
  if(old&&(row.last<old.last||row.last===old.last&&row.identity!==old.identity))throw Error('Observation row rollback or conflict');
 }
}
function missing(e:unknown):boolean{return (e as NodeJS.ErrnoException)?.code==='ENOENT';}
function dirIdentity(a:fs.Stats,b:fs.Stats):boolean{return a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.gid===b.gid&&a.mode===b.mode;}
function fileIdentity(a:fs.Stats,b:fs.Stats):boolean{
 return dirIdentity(a,b)&&a.nlink===b.nlink&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
}
/** Trust root and the configured dedicated publisher UID only. Node lacks
 * general openat/renameat APIs: cooperating same-UID publishers and root are
 * within the deployment trust boundary, never hostile users of these lanes. */
function parentProtection(c:ObservationMailboxConfig):fs.Stats{
 const parent=path.dirname(c.outputFile),root=path.parse(parent).root;
 if(fs.realpathSync(parent)!==parent)throw Error('Unsafe observation directory');
 const dirs=[root];
 for(const p of path.relative(root,parent).split(path.sep).filter(Boolean))dirs.push(path.join(dirs[dirs.length-1],p));
 let leaf:fs.Stats|undefined;
 for(const dir of dirs){
  const s=fs.lstatSync(dir);
  if(!s.isDirectory()||s.isSymbolicLink()||(s.mode&0o022)!==0||(s.uid!==0&&s.uid!==c.publisherUid))throw Error('Unsafe observation ancestry');
  // The separately configured dashboard reader group must be able to
  // traverse every ancestor. Actual service membership/ACLs are a separate
  // deployment test, never inferred from a UID or mode alone.
  if((s.mode&0o001)===0&&(s.gid!==c.readerGid||(s.mode&0o010)===0))throw Error('Observation reader cannot traverse ancestry');
  if(dir===parent){if(s.uid!==c.publisherUid||s.gid!==c.readerGid||(s.mode&0o7777)!==0o750)throw Error('Unsafe publisher directory');leaf=s;}
 }
 if(!leaf)throw Error('Missing observation directory');
 return leaf;
}
function protectedFile(s:fs.Stats,c:ObservationMailboxConfig,gid:number):boolean{
 return s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.uid===c.publisherUid&&s.gid===gid&&gid===c.readerGid&&(s.mode&0o7777)===0o640&&s.size>=1&&s.size<=MAX_BYTES;
}
function lstatIfPresent(file:string):fs.Stats|undefined{
 try{return fs.lstatSync(file);}catch(e){if(missing(e))return undefined;throw e;}
}
function currentFile(c:ObservationMailboxConfig,gid:number):{bytes:Buffer;stat:fs.Stats}|undefined{
 const before=lstatIfPresent(c.outputFile);
 if(!before)return undefined;
 if(!protectedFile(before,c,gid)||fs.realpathSync(c.outputFile)!==c.outputFile)throw Error('Unsafe existing observation record');
 const fd=fs.openSync(c.outputFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{
  const open=fs.fstatSync(fd);
  if(!protectedFile(open,c,gid)||!fileIdentity(before,open))throw Error('Changing observation record');
  const buf=Buffer.alloc(open.size+1);let n=0;
  while(n<buf.length){const got=fs.readSync(fd,buf,n,buf.length-n,n);if(!got)break;n+=got;}
  const end=fs.fstatSync(fd),named=lstatIfPresent(c.outputFile);
  if(n!==open.size||!protectedFile(end,c,gid)||!fileIdentity(open,end)||!named||!fileIdentity(end,named))throw Error('Changing observation record');
  return {bytes:buf.subarray(0,n),stat:end};
 }finally{fs.closeSync(fd);}
}
function sameExisting(expected:fs.Stats|undefined,current:fs.Stats|undefined):boolean{
 return expected===undefined?current===undefined:current!==undefined&&fileIdentity(expected,current);
}
function publish(c:ObservationMailboxConfig,bytes:Buffer,next:Validated,now:number):'published'|'unchanged'{
 const parent=path.dirname(c.outputFile),guard=parentProtection(c);
 const dfd=fs.openSync(parent,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 const checkDir=()=>{if(!dirIdentity(guard,fs.fstatSync(dfd))||!dirIdentity(guard,parentProtection(c)))throw Error('Changing observation directory');};
 const lock=path.join(parent,'.'+path.basename(c.outputFile)+'.publish-lock');
 let lockStat:fs.Stats|undefined,temp:string|undefined,tempStat:fs.Stats|undefined;
 try{
  checkDir();
  // Serialize all cooperating writers of this exact output, including
  // cross-process races. A crash-left lock must be handled by the operator.
  fs.mkdirSync(lock,{mode:0o700});lockStat=fs.lstatSync(lock);
  if(!lockStat.isDirectory()||lockStat.uid!==c.publisherUid||(lockStat.mode&0o077)!==0)throw Error('Unsafe publisher lock');
  checkDir();
  const prior=currentFile(c,guard.gid);
  if(prior){
   const old=validated(prior.bytes,now); // Invalid old state is not overwritten.
   if(prior.bytes.equals(bytes)){checkDir();return 'unchanged';}
   monotonic(old,next);
  }
  temp=path.join(parent,'.observation-'+randomUUID()+'.tmp');
  const fd=fs.openSync(temp,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
  try{
   tempStat=fs.fstatSync(fd);
   if(!tempStat.isFile()||tempStat.nlink!==1||tempStat.uid!==c.publisherUid)throw Error('Unsafe new observation file');
   if(tempStat.gid!==guard.gid)fs.fchownSync(fd,-1,guard.gid);
   fs.fchmodSync(fd,0o640);
   fs.writeFileSync(fd,bytes);
   fs.fsyncSync(fd);
   tempStat=fs.fstatSync(fd);
   if(!protectedFile(tempStat,c,guard.gid)||tempStat.size!==bytes.length)throw Error('Unsafe new observation record');
  }finally{fs.closeSync(fd);}
  checkDir();
  const named=lstatIfPresent(temp);
  if(!named||!fileIdentity(tempStat,named)||!sameExisting(prior?.stat,lstatIfPresent(c.outputFile)))throw Error('Changing observation publish target');
  fs.renameSync(temp,c.outputFile);temp=undefined;
  const published=lstatIfPresent(c.outputFile);
  if(!published||!protectedFile(published,c,guard.gid)||!dirIdentity(tempStat,published)||published.size!==tempStat.size)throw Error('Observation publication changed');
  checkDir();fs.fsyncSync(dfd);
  return 'published';
 }finally{
  // Never remove a lock that this invocation did not successfully acquire.
  try{
   if(temp&&tempStat){const named=lstatIfPresent(temp);if(named&&named.dev===tempStat.dev&&named.ino===tempStat.ino)fs.unlinkSync(temp);}
   if(lockStat){const named=lstatIfPresent(lock);if(named&&dirIdentity(lockStat,named))fs.rmdirSync(lock);}
  }finally{fs.closeSync(dfd);}
 }
}
/** One bounded read of the exact current private default-branch file. Publishing
 * never refreshes capturedAt/lastSeenAt and does not infer a provider session.
 * The caller may schedule this only after separately approving deployment. */
export async function publishObservationMailboxOnce(input:unknown,api:ObservationMailboxAdapter,clock:()=>number=Date.now):Promise<ObservationMailboxResult>{
 let c:ObservationMailboxConfig;
 try{
  c=config(input);
  if(!api||typeof api.repository!=='function'||typeof api.branch!=='function'||typeof api.treeEntry!=='function'||typeof api.file!=='function'||typeof api.publisherProvenance!=='function'||typeof clock!=='function')throw Error('No scoped reader');
  parentProtection(c);
 }catch{return {state:'refused',reason:'invalid-configuration'};}
 let data:Buffer,next:Validated,now:number;
 try{
  checkRepository(await bounded(signal=>api.repository(c.repository,signal)),c);
  const {head,rootTreeSha}=branchIdentity(await bounded(signal=>api.branch(c.repository,c.defaultBranch,signal)),c);
  const blob=treeBlob(await bounded(signal=>api.treeEntry(c.repository,c.repositoryId,c.mailboxPath,head,signal)),c,head,rootTreeSha);
  data=blobBytes(await bounded(signal=>api.file(c.repository,c.repositoryId,c.mailboxPath,head,signal)),c,head,blob);
  const publisher:PublisherProvenanceRequest={repositoryId:c.repositoryId,repository:c.repository,branch:c.defaultBranch,ref:head,path:c.mailboxPath,blobSha:blob,
   contentSha256:createHash('sha256').update(data).digest('hex'),method:c.publisherProvenanceMethod,authorityRef:c.publisherAuthorityRef};
  // Give the adapter an immutable copy, not the expected object it will be
  // compared with. Response fields cannot establish their own trust anchor.
  provePublisher(await bounded(signal=>api.publisherProvenance(Object.freeze({...publisher}),signal)),publisher);
  // A mutable ref, rename, or visibility change during intake is not accepted.
  checkRepository(await bounded(signal=>api.repository(c.repository,signal)),c);
  const recheck=branchIdentity(await bounded(signal=>api.branch(c.repository,c.defaultBranch,signal)),c);
  if(recheck.head!==head||recheck.rootTreeSha!==rootTreeSha)throw Error('Mailbox branch changed');
  now=nowCheck(clock());next=validated(data,now);
 }catch{return {state:'refused',reason:'mailbox-unavailable-or-invalid'};}
 try{
  const state=publish(c,data,next,now);
  return {state,capturedAt:next.snapshot.capturedAt!,stale:next.snapshot.stale,rowCount:next.snapshot.rows.length};
 }catch{return {state:'refused',reason:'local-protection-or-rollback'};}
}
