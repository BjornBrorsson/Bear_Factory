import * as fs from 'fs';
import * as path from 'path';

const MAX_BYTES = 192 * 1024;
const MAX_ROWS = 200;
export const SESSION_FRESHNESS_MS = 5 * 60 * 1000;
const states = ['running','waiting','paused','idle','completed','failed','unknown'] as const;
type SessionState = typeof states[number];
type Capability = boolean | null;
interface Capabilities { view:Capability; message:Capability; pause:Capability; resume:Capability; }
export interface SessionObservation {
  alias:string; revision:string; source:'dot'|'runner'|'provider';
  lastSeenAt:string; state:SessionState; lastReportedState:SessionState;
  freshness:'fresh'|'stale'; capabilities:Capabilities; project?:string; ticket?:string;
}
export interface SessionObservationSnapshot {
  configured:boolean; available:boolean; capturedAt:string|null; stale:boolean; rows:SessionObservation[];
}
const unknownCapabilities = ():Capabilities => ({view:null,message:null,pause:null,resume:null});
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX64 = /^[a-f0-9]{64}$/;
function exact(value:unknown,required:string[],optional:string[]=[]):Record<string,unknown> {
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid observation object');
  const obj=value as Record<string,unknown>,keys=Object.keys(obj);
  if(required.some(k=>!Object.prototype.hasOwnProperty.call(obj,k))||keys.some(k=>!required.includes(k)&&!optional.includes(k)))throw Error('Unexpected observation field');
  return obj;
}
function instant(value:unknown,now:number):string {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))throw Error('Timestamp must be UTC ISO');
  const millis=Date.parse(value);
  if(!Number.isFinite(millis)||new Date(millis).toISOString()!==value||millis>now+30000)throw Error('Invalid timestamp');
  return value;
}
function label(value:unknown,max:number):string {
  if(typeof value!=='string'||value.length>max||value.trim()!==value||!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(value)||/(?:github_pat_|gh[pousr]_|cfat_|sk-|AIza|AKIA|[A-Za-z0-9_-]{32,})/i.test(value))throw Error('Invalid observation label');
  return value;
}
function capability(value:unknown):Capability {
  if(value!==true&&value!==false&&value!==null)throw Error('Unreported capability must be null');
  return value;
}
/** Observation data, not an authorization or dispatch source. Alias must be random, not the underlying provider/session ID. */
export function parseSessionObservations(raw:unknown,now=Date.now()):SessionObservationSnapshot {
  const data=exact(raw,['schemaVersion','capturedAt','observations']);
  if(data.schemaVersion!==1||!Array.isArray(data.observations)||data.observations.length>MAX_ROWS)throw Error('Invalid observation schema');
  const capturedAt=instant(data.capturedAt,now),captureMs=Date.parse(capturedAt),stale=now-captureMs>SESSION_FRESHNESS_MS;
  const aliases=new Set<string>();
  const rows=data.observations.map((value):SessionObservation=>{
    const row=exact(value,['alias','revision','source','state','lastSeenAt','capabilities'],['project','ticket']);
    if(typeof row.alias!=='string'||!UUID.test(row.alias)||aliases.has(row.alias)||typeof row.revision!=='string'||!HEX64.test(row.revision))throw Error('Invalid or duplicate observation identity');
    aliases.add(row.alias);
    if(row.source!=='dot'&&row.source!=='runner'&&row.source!=='provider')throw Error('Unknown observation source');
    if(!states.includes(row.state as SessionState))throw Error('Unknown reported state');
    const lastSeenAt=instant(row.lastSeenAt,now),lastMs=Date.parse(lastSeenAt);
    if(lastMs>captureMs)throw Error('Observation newer than snapshot');
    const caps=exact(row.capabilities,['view','message','pause','resume']);
    const capabilities={view:capability(caps.view),message:capability(caps.message),pause:capability(caps.pause),resume:capability(caps.resume)};
    const rowStale=stale||now-lastMs>SESSION_FRESHNESS_MS;
    return {alias:row.alias,revision:row.revision,source:row.source,state:rowStale?'unknown':row.state as SessionState,lastReportedState:row.state as SessionState,lastSeenAt,freshness:rowStale?'stale':'fresh',capabilities:rowStale?unknownCapabilities():capabilities,...(row.project!==undefined?{project:label(row.project,120)}:{}),...(row.ticket!==undefined?{ticket:label(row.ticket,60)}:{})};
  });
  return {configured:true,available:true,capturedAt,stale,rows};
}
/** No ownership assumptions on Windows: POSIX mode/UID checks are not ACL validation. */
export function validSessionPublisherUid(value:unknown):value is number {
  return typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<0xffffffff;
}
function protectedAncestry(file:string,publisherUid:number):void {
  const parentPath=path.dirname(file),root=path.parse(parentPath).root;
  const ancestors=[root];
  for(const name of path.relative(root,parentPath).split(path.sep).filter(Boolean)){
    ancestors.push(path.join(ancestors[ancestors.length-1],name));
  }
  // An unrelated user able to rename any ancestor can substitute an entire
  // otherwise-private directory. Trust only root and the configured publisher.
  for(const directory of ancestors){
    const stat=fs.lstatSync(directory);
    if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o022)!==0||(stat.uid!==0&&stat.uid!==publisherUid))throw Error('Unsafe observation ancestry');
    if(directory===parentPath&&(stat.uid!==publisherUid||(stat.mode&0o007)!==0))throw Error('Unsafe publisher directory');
  }
}
function protectedFile(stat:fs.Stats,publisherUid:number):boolean {
  return stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.uid===publisherUid&&
    (stat.mode&0o027)===0&&stat.size>=1&&stat.size<=MAX_BYTES;
}
function sameFile(a:fs.Stats,b:fs.Stats):boolean {
  return a.ino===b.ino&&a.dev===b.dev&&a.size===b.size&&a.uid===b.uid&&a.gid===b.gid&&
    a.mode===b.mode&&a.nlink===b.nlink&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
}
/** Read one bounded snapshot from a pinned, protected POSIX publisher. */
export function readSessionObservations(file?:string,publisherUid?:number,now=Date.now()):SessionObservationSnapshot {
  const missing={configured:!!file,available:false,capturedAt:null,stale:true,rows:[]};
  if(!file)return missing;
  try {
    if(process.platform==='win32'||typeof process.getuid!=='function'||!fs.constants.O_NOFOLLOW||!validSessionPublisherUid(publisherUid))throw Error('Protected publisher identity unavailable');
    if(!path.isAbsolute(file)||fs.realpathSync(file)!==path.resolve(file))throw Error('Unsafe observation path');
    protectedAncestry(file,publisherUid);
    const before=fs.lstatSync(file);
    if(!protectedFile(before,publisherUid))throw Error('Unsafe observation file');
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const current=fs.fstatSync(fd);
      if(!protectedFile(current,publisherUid)||!sameFile(before,current))throw Error('Changing observation file');
      const data=Buffer.alloc(current.size+1);let n=0;
      while(n<data.length){const got=fs.readSync(fd,data,n,data.length-n,n);if(!got)break;n+=got;}
      const end=fs.fstatSync(fd);
      if(n!==current.size||!protectedFile(end,publisherUid)||!sameFile(current,end))throw Error('Changing observation file');
      protectedAncestry(file,publisherUid);
      return parseSessionObservations(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,n))),now);
    }finally{fs.closeSync(fd);}
  }catch{return missing;}
}
