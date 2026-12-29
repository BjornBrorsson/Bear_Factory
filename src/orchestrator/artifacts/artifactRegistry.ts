import * as fs from 'node:fs';
import * as path from 'node:path';
import {ArtifactAuthenticator,ArtifactStatus,VerifyArtifactEvidence,isArtifactId,verifyArtifactReceipt,MAX_METADATA_BYTES,MAX_FRESH_MS} from './artifactMetadata';

const MAX_RECORDS=1000;
export type ViewRequest={kind:'list'}|{kind:'read';artifactId:string};
/** Application must authenticate real owner, not a machine token or agent content. */
export type VerifyArtifactViewer=(authContext:unknown,request:Readonly<ViewRequest>)=>boolean;
export interface RegistryConfig {
 privateRoot:string;
 /** All known private queues, results, bridge/observation roots and checkout roots. */
 excludedRoots:readonly string[];
 authenticator:ArtifactAuthenticator;
 verifyEvidence:VerifyArtifactEvidence;
 verifyViewer:VerifyArtifactViewer;
 /** Trusted synthetic fixture clock only; production uses Date.now. */
 clock?:()=>number;
}
function overlaps(a:string,b:string):boolean{return a===b||a.startsWith(b+path.sep)||b.startsWith(a+path.sep);}
function canonicalAbsolute(x:unknown):x is string{return typeof x==='string'&&path.isAbsolute(x)&&path.resolve(x)===x&&x!=='/';}
function clockCheck(now:number){if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('Invalid artifact clock');}
/**
 * Inactive read-only metadata receipt registry. No publication, owner API,
 * backing-store access, garbage collection, filesystem download, or links.
 * Dedicated trusted broker UID; same-UID attacker is outside this boundary.
 */
export class ArtifactRegistry {
 private readonly root:string;
 private readonly uid:number;
 private readonly config:RegistryConfig;
 constructor(config:RegistryConfig){
  if(process.platform!=='linux'||typeof process.getuid!=='function')throw Error('Protected artifact registry requires Linux');
  if(!config||!canonicalAbsolute(config.privateRoot)||!Array.isArray(config.excludedRoots)||config.excludedRoots.length>100||
   typeof config.authenticator?.verify!=='function'||typeof config.verifyEvidence!=='function'||typeof config.verifyViewer!=='function'||config.clock!==undefined&&typeof config.clock!=='function')
   throw Error('Invalid protected artifact registry config');
  this.root=config.privateRoot;this.uid=process.getuid();
  this.config={...config,excludedRoots:[...config.excludedRoots]};
  if(this.config.excludedRoots.some(other=>!canonicalAbsolute(other)||overlaps(this.root,other)||fs.existsSync(other)&&fs.realpathSync(other)!==other))throw Error('Artifact registry must be disjoint from other private roots');
  this.validateDirectory();
 }
 private validateDirectory(){
  if(fs.realpathSync(this.root)!==this.root)throw Error('Unsafe artifact registry path');
  const st=fs.lstatSync(this.root);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==this.uid||(st.mode&0o7777)!==0o700)throw Error('Unsafe artifact registry directory');
  for(let d=path.dirname(this.root);;d=path.dirname(d)){
   const a=fs.lstatSync(d);
   if(!a.isDirectory()||a.isSymbolicLink()||(a.uid!==0&&a.uid!==this.uid)||((a.mode&0o022)!==0&&!(a.uid===0&&(a.mode&0o1000)!==0)))throw Error('Unsafe artifact registry hierarchy');
   if(d===path.dirname(d))break;
  }
 }
 private safeFile(s:fs.Stats):boolean{return s.isFile()&&!s.isSymbolicLink()&&s.uid===this.uid&&(s.mode&0o7777)===0o600&&s.nlink===1&&s.size>0&&s.size<=MAX_METADATA_BYTES;}
 private read(name:string):unknown{
  this.validateDirectory();
  const file=path.join(this.root,name);
  const old=fs.lstatSync(file);
  if(!this.safeFile(old)||fs.realpathSync(file)!==file)throw Error('Unsafe artifact metadata record');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
   const first=fs.fstatSync(fd);
   if(!this.safeFile(first)||first.dev!==old.dev||first.ino!==old.ino||first.size!==old.size||first.ctimeMs!==old.ctimeMs||first.mtimeMs!==old.mtimeMs)throw Error('Changing artifact metadata');
   const bytes=Buffer.alloc(first.size+1);let n=0;
   while(n<bytes.length){const got=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!got)break;n+=got;}
   const end=fs.fstatSync(fd);
   if(!this.safeFile(end)||n!==first.size||end.size!==first.size||end.ctimeMs!==first.ctimeMs||end.mtimeMs!==first.mtimeMs)throw Error('Changing artifact metadata');
   const json=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,n)),raw=JSON.parse(json);
   if(JSON.stringify(raw)!==json)throw Error('Non-canonical or duplicate-key artifact metadata');
   return raw;
  }finally{fs.closeSync(fd);}
 }
 private collect(auth:unknown,request:ViewRequest):ArtifactStatus[]{
  // No existence oracle, directory scan, record access or evidence callback before owner authorization.
  if(this.config.verifyViewer(auth,Object.freeze(request))!==true)throw Error('Artifact owner authorization unavailable');
  this.validateDirectory();
  const now=this.config.clock?this.config.clock():Date.now();clockCheck(now);
  const names:string[]=[];
  const dir=fs.opendirSync(this.root);
  try{for(let entry=dir.readSync();entry!==null;entry=dir.readSync()){
   if(names.length>=MAX_RECORDS)throw Error('Artifact registry capacity exceeded');
   if(!entry.name.endsWith('.json')||!isArtifactId(entry.name.slice(0,-5))||!entry.isFile()||entry.isSymbolicLink())throw Error('Unexpected artifact registry entry');
   names.push(entry.name);
  }}finally{dir.closeSync();}
  names.sort();
  const artifactIds=new Set<string>(),requestIds=new Set<string>(),objects=new Set<string>(),out:ArtifactStatus[]=[];
  for(const name of names){
   const {receipt,status}=verifyArtifactReceipt(this.read(name),this.config.authenticator,this.config.verifyEvidence,now);
   const id=receipt.identity,objectKey=id.backend+':'+id.objectRef;
   if(name!==id.artifactId+'.json'||artifactIds.has(id.artifactId)||requestIds.has(id.requestId)||objects.has(objectKey))throw Error('Conflicting artifact registry identity');
   artifactIds.add(id.artifactId);requestIds.add(id.requestId);objects.add(objectKey);
   out.push(status);
  }
  const ended=this.config.clock?this.config.clock():Date.now();clockCheck(ended);
  if(ended<now||ended-now>5000)throw Error('Artifact metadata scan timed out');
  // Refuse a scan that crossed an expiry/freshness boundary. Caller may re-read.
  for(const item of out){const check=Date.parse(item.availabilityCheckedAt)+MAX_FRESH_MS,expiry=Date.parse(item.expiresAt),retention=Date.parse(item.retainUntil);
   if([check,expiry,retention].some(boundary=>now<boundary&&ended>=boundary))throw Error('Artifact metadata status changed during scan');}
  return out;
 }
 list(authContext:unknown):ArtifactStatus[]{return this.collect(authContext,{kind:'list'});}
 get(authContext:unknown,artifactId:string):ArtifactStatus|undefined{
  if(!isArtifactId(artifactId))throw Error('Invalid artifact id');
  return this.collect(authContext,{kind:'read',artifactId}).find(r=>r.artifactId===artifactId);
 }
}
