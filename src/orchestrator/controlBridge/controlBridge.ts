import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { JOB_STATES, JobState } from '../executor/jobStore';
import { WAIT_REASONS, WaitReason } from '../dashboard/ticketExecutions';

export const MAX_COMMAND_BYTES=8192, MAX_RESULT_BYTES=16384, MAX_TTL_MS=24*3600000;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SHA=/^[0-9a-f]{40}$/;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTOR=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SECRET=/(?:github_pat_|gh[pousr]_|cfat_|sk-(?:proj-)?|AIza|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[a-z0-9._~+\/-]{12,}|(?:api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*['"]?[A-Za-z0-9+/_=-]{8,}|\b[A-Za-z0-9_=-]{64,}\b)/i;
export const isId=(v:unknown):v is string=>typeof v==='string'&&UUID.test(v);
export const isSha=(v:unknown):v is string=>typeof v==='string'&&SHA.test(v);
export const isRepo=(v:unknown):v is string=>typeof v==='string'&&REPO.test(v)&&!v.split('/').some(s=>s==='.'||s==='..');
export const isActor=(v:unknown):v is string=>typeof v==='string'&&ACTOR.test(v);
export const isPositiveInt=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
export function exactObject(v:unknown,keys:string[]):Record<string,unknown>{
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).some(k=>!keys.includes(k))||Object.keys(v).length!==keys.length)throw Error('invalid-schema');
 return v as Record<string,unknown>;
}
function timestamp(v:unknown):number{
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v)||!Number.isFinite(Date.parse(v)))throw Error('invalid-time');
 return Date.parse(v);
}
export function cleanText(v:unknown,max:number):v is string{
 return typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)&&!SECRET.test(v);
}
export const isTicketId=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(v)&&!v.includes('..')&&cleanText(v,80);
export const safeTicketLabel=(v:unknown):v is string=>cleanText(v,80)&&/^[\p{L}\p{N}][\p{L}\p{N} ._@/-]{0,79}$/u.test(v);
/** A name only; the apply worker decides whether the project has that agent. */
export const isAgentName=(v:unknown):v is string=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(v);
export type BridgeAction='start'|'jobs'|'status'|'action-status'|'find-ticket'|'assign'|'comment';
interface BaseCommand {version:1;id:string;createdAt:string;expiresAt:string;action:BridgeAction;}
export type BridgeCommand=BaseCommand & ({action:'status'}|{action:'jobs'}|{action:'action-status';actionId:string}|{action:'find-ticket';repository:string;ticketId:string}|{action:'start';repository:string;ticketId:string;agent:string}|{action:'assign'|'comment';repository:string;detailKey:string;blobSha:string;value:string});
export function validateCommand(input:unknown,expectedId:string,now=Date.now(),checkExpiry=true):BridgeCommand{
 if(!input||typeof input!=='object')throw Error('invalid-command');
 const action=(input as any).action;
 const common=['version','id','action','createdAt','expiresAt'];
 if(!['start','jobs','status','action-status','find-ticket','assign','comment'].includes(action))throw Error('invalid-action');
 const v=exactObject(input,common.concat(action==='status'||action==='jobs'?[]:action==='action-status'?['actionId']:action==='find-ticket'?['repository','ticketId']:action==='start'?['repository','ticketId','agent']:['repository','detailKey','blobSha','value']));
 if(v.version!==1||!isId(v.id)||v.id!==expectedId)throw Error('invalid-ID');
 const created=timestamp(v.createdAt),expires=timestamp(v.expiresAt);
 if(expires<=created||expires-created>MAX_TTL_MS||(checkExpiry&&(now>=expires||created>now+120000)))throw Error('expired-or-invalid-TTL');
 const base={version:1 as const,id:v.id,createdAt:v.createdAt as string,expiresAt:v.expiresAt as string};
 if(action==='status'||action==='jobs')return {...base,action};
 if(action==='action-status'){if(!isId(v.actionId))throw Error('invalid-action-ID');return {...base,action,actionId:v.actionId}}
 if(action==='find-ticket'){if(!isRepo(v.repository)||!isTicketId(v.ticketId))throw Error('invalid-ticket-lookup');return {...base,action,repository:v.repository,ticketId:v.ticketId}}
 if(action==='start'){if(!isRepo(v.repository)||!isTicketId(v.ticketId))throw Error('invalid-ticket-lookup');if(!isAgentName(v.agent))throw Error('invalid-agent');return {...base,action,repository:v.repository,ticketId:v.ticketId,agent:v.agent}}
 if(!isRepo(v.repository)||typeof v.detailKey!=='string'||!/^[a-f0-9]{64}$/.test(v.detailKey)||!isSha(v.blobSha)||!cleanText(v.value,4000))throw Error('invalid-ticket-target');
 if(action==='assign'&&!isAgentName(v.value))throw Error('invalid-agent');
 return {...base,action,repository:v.repository,detailKey:v.detailKey,blobSha:v.blobSha,value:v.value};
}
export function parseJson(raw:Buffer,max:number):unknown{
 if(raw.length>max||raw.length===0)throw Error('document-size');
 // Invalid UTF-8 is not accepted.
 const s=new TextDecoder('utf-8',{fatal:true}).decode(raw);
 return JSON.parse(s);
}
export const digest=(raw:Buffer)=>createHash('sha256').update(raw).digest('hex');
export const isGitObjectId=(v:unknown):v is string=>typeof v==='string'&&/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
export const gitBlob=(raw:Buffer,length=40)=>createHash(length===64?'sha256':'sha1').update('blob '+raw.length+'\0').update(raw).digest('hex');
export interface VerifiedCommand {version:1;issueNumber:number;issueId:number;actorId:number;commandDigest:string;command:BridgeCommand;}
export function verifyEnvelope(v:unknown,id:string):VerifiedCommand{
 const o=exactObject(v,['version','issueNumber','issueId','actorId','commandDigest','command']);
 if(o.version!==1||!isPositiveInt(o.issueNumber)||!isPositiveInt(o.issueId)||!isPositiveInt(o.actorId)||typeof o.commandDigest!=='string'||!/^[a-f0-9]{64}$/.test(o.commandDigest))throw Error('invalid-envelope');
 return {...o,command:validateCommand(o.command,id,Date.now(),false)} as VerifiedCommand;
}
const STATES=['accepted','awaiting-orchestration','queued','published','failed','pending','routed','selected','needs-decision','waiting','blocked','merged','review-approved','direct-queued','waiting-for-predecessor','committed','reconciled','not-found','with-dispatcher','expired','rejected','ok'] as const;
const CODES=['status','jobs','executor-unavailable','action-status','find-ticket','ambiguous-ticket','assignment-request','comment-request','expired','scope-denied','stale-ticket','completed-ticket','publisher-unavailable','start-request','agent-unavailable','not-found','request-rejected'] as const;
export interface BridgeTicketMetadata {repository:string;ticketId:string;column:string|null;assignee:string|null;detailKey:string|null;blobSha:string|null;writeEnabled:boolean;triage:'agent-ready'|'split'|'human-gate'|null;}
export interface BridgeSession {role:'implementation'|'review';provider:string;sessionId:string|null;state:string;active:boolean;}
/** The dispatcher's own record of a job. Free text (messages, questions, findings) stays on the server. */
export interface BridgeJob {state:JobState;/** Set while the job is paused or interrupted. */waitReason:WaitReason|null;retryAt:string|null;recommendedAgent:string|null;active:boolean;updatedAt:string;provider:string|null;hasQuestion:boolean;testsPassed:boolean|null;reviewApproved:boolean|null;prUrl:string|null;sessions:BridgeSession[];}
/** One line of the overview; `job` is the same record that action-status returns, with the latest session only. */
export interface BridgeJobRow {repository:string;ticketId:string;agent:string;job:BridgeJob;}
export const MAX_BRIDGE_SESSIONS=4,MAX_BRIDGE_JOBS=25;
export const isSessionId=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(v)&&!SECRET.test(v);
const SESSION_STATES=['running','completed','failed','interrupted'];
export const isPullUrl=(v:unknown):v is string=>typeof v==='string'&&v.length<=250&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d{0,9}$/.test(v);
function verifyJob(v:unknown):void{
 // Results saved before these fields existed must stay valid.
 const j=exactObject(v&&typeof v==='object'&&!('waitReason' in v)?{waitReason:null,retryAt:null,recommendedAgent:null,...v}:v,['state','waitReason','retryAt','recommendedAgent','active','updatedAt','provider','hasQuestion','testsPassed','reviewApproved','prUrl','sessions']);
 timestamp(j.updatedAt);if(j.retryAt!==null)timestamp(j.retryAt);
 if((j.waitReason!==null&&!(WAIT_REASONS as readonly unknown[]).includes(j.waitReason))||(j.recommendedAgent!==null&&!isAgentName(j.recommendedAgent)))throw Error('invalid-job-result');
 if(!(JOB_STATES as readonly unknown[]).includes(j.state)||typeof j.active!=='boolean'||typeof j.hasQuestion!=='boolean'||![null,true,false].includes(j.testsPassed as any)||![null,true,false].includes(j.reviewApproved as any)||(j.provider!==null&&!isAgentName(j.provider))||(j.prUrl!==null&&!isPullUrl(j.prUrl))||!Array.isArray(j.sessions)||j.sessions.length>MAX_BRIDGE_SESSIONS)throw Error('invalid-job-result');
 for(const raw of j.sessions){const s=exactObject(raw,['role','provider','sessionId','state','active']);if(!['implementation','review'].includes(s.role as string)||!isAgentName(s.provider)||(s.sessionId!==null&&!isSessionId(s.sessionId))||!SESSION_STATES.includes(s.state as string)||typeof s.active!=='boolean')throw Error('invalid-job-result')}
}
export interface BridgeResult {version:1;id:string;commandDigest:string;action:BridgeAction;state:typeof STATES[number];code:typeof CODES[number];processedAt:string;boards?:number;ready?:number;blocked?:number;agent?:string|null;/** Agents the dispatcher can start for this project. */agents?:string[];job?:BridgeJob;/** Unfinished jobs first. */jobs?:BridgeJobRow[];moreJobs?:number;dispatcherRunning?:boolean;ticket?:BridgeTicketMetadata;}
export function verifyResult(v:unknown,e:VerifiedCommand):BridgeResult{
 if(!v||typeof v!=='object')throw Error('invalid-result');
 const allowed=['version','id','commandDigest','action','state','code','processedAt','boards','ready','blocked','agent','agents','job','jobs','moreJobs','dispatcherRunning','ticket'];
 const o=exactObject(v,Object.keys(v).filter(k=>allowed.includes(k)));
 if(o.version!==1||o.id!==e.command.id||o.commandDigest!==e.commandDigest||o.action!==e.command.action||!(STATES as readonly unknown[]).includes(o.state)||!(CODES as readonly unknown[]).includes(o.code))throw Error('invalid-result');
 timestamp(o.processedAt);
 for(const key of ['boards','ready','blocked','moreJobs'])if(o[key]!==undefined&&(typeof o[key]!=='number'||!Number.isSafeInteger(o[key])||o[key]<0))throw Error('invalid-result');
 if(o.agent!==undefined&&o.agent!==null&&!isAgentName(o.agent))throw Error('invalid-result');
 if(o.agents!==undefined&&(!['find-ticket','start','assign'].includes(e.command.action)||!Array.isArray(o.agents)||o.agents.length>20||!o.agents.every(isAgentName)))throw Error('invalid-result');
 if((o.jobs!==undefined||o.moreJobs!==undefined)&&e.command.action!=='jobs'||o.dispatcherRunning!==undefined&&(!['jobs','action-status'].includes(e.command.action)||typeof o.dispatcherRunning!=='boolean'))throw Error('invalid-job-result');
 if(o.jobs!==undefined){if(!Array.isArray(o.jobs)||o.jobs.length>MAX_BRIDGE_JOBS)throw Error('invalid-job-result');for(const raw of o.jobs){const r=exactObject(raw,['repository','ticketId','agent','job']);if(!isRepo(r.repository)||!isTicketId(r.ticketId)||!isAgentName(r.agent))throw Error('invalid-job-result');verifyJob(r.job)}}
 if(o.job!==undefined){if(e.command.action!=='action-status')throw Error('invalid-job-result');verifyJob(o.job)}
 if(o.ticket!==undefined){
  if(e.command.action!=='find-ticket'||o.state!=='ok'||o.code!=='find-ticket')throw Error('invalid-ticket-result');
  const t=exactObject(o.ticket,['repository','ticketId','column','assignee','detailKey','blobSha','writeEnabled','triage']);
  if(t.repository!==e.command.repository||t.ticketId!==e.command.ticketId||typeof t.writeEnabled!=='boolean'||(t.column!==null&&!safeTicketLabel(t.column))||(t.assignee!==null&&!safeTicketLabel(t.assignee))||(!([null,'agent-ready','split','human-gate'] as unknown[]).includes(t.triage)))throw Error('invalid-ticket-result');
  const pair=t.detailKey!==null||t.blobSha!==null;
  if(pair&&(typeof t.detailKey!=='string'||!/^[a-f0-9]{64}$/.test(t.detailKey)||!isSha(t.blobSha)))throw Error('invalid-ticket-result');
  if(t.writeEnabled&&!pair)throw Error('invalid-ticket-result');
 }else if(e.command.action==='find-ticket'&&o.state==='ok')throw Error('ticket-result-required');
 return o as unknown as BridgeResult;
}
export function absolute(v:unknown):string{if(typeof v!=='string'||!path.isAbsolute(v)||path.resolve(v)!==v)throw Error('invalid-path');return v}
export function directory(p:string,owner?:number,writeByOwnerOnly=true):string{
 const st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(p)!==p)throw Error('unsafe-directory');
 if(process.platform!=='win32'&&((owner!==undefined&&st.uid!==owner)||(writeByOwnerOnly&&(st.mode&0o022)!==0)))throw Error('unsafe-directory-permissions');
 return p;
}
export function secureRead(p:string,max:number,owner?:number,secret=false):Buffer{
 const before=fs.lstatSync(p);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>max)throw Error('unsafe-file');
 if(process.platform!=='win32'&&((owner!==undefined&&before.uid!==owner)||(before.mode&(secret?0o077:0o022))!==0))throw Error('unsafe-file-permissions');
 const fd=fs.openSync(p,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 try{const after=fs.fstatSync(fd);if(!after.isFile()||after.ino!==before.ino||after.dev!==before.dev||after.size>max||after.nlink!==1)throw Error('unsafe-file-race');const data=Buffer.alloc(after.size+1);const length=fs.readSync(fd,data,0,data.length,0);if(length!==after.size)throw Error('file-changed');return data.subarray(0,length)}finally{fs.closeSync(fd)}
}
export function immutableWrite(dir:string,name:string,value:unknown,gid?:number):boolean{
 if(!/^[a-f0-9-]{36}\.json$/.test(name))throw Error('invalid-filename');
 const content=Buffer.from(JSON.stringify(value)+'\n'),target=path.join(dir,name);
 const temporary=path.join(dir,'.tmp-'+randomUUID());
 const fd=fs.openSync(temporary,'wx',0o640);
 try{if(gid!==undefined&&process.platform!=='win32')fs.fchownSync(fd,-1,gid);fs.writeFileSync(fd,content);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 try{fs.linkSync(temporary,target);return true}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;return false}finally{fs.unlinkSync(temporary)}
}
export function listIds(dir:string,max=10000):string[]{
 const files=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isFile()&&isId(x.name.slice(0,-5))&&x.name.endsWith('.json')).map(x=>x.name.slice(0,-5)).sort();
 if(files.length>max)throw Error('spool-limit');return files;
}
export function loadConfig(p:string,max=16384):unknown{
 absolute(p);const owner=process.platform==='win32'?undefined:0;return parseJson(secureRead(p,max,owner),max);
}
