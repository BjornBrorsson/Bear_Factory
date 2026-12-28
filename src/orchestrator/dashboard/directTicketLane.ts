import * as fs from 'fs';
import * as path from 'path';
import type {DirectTicketResult} from './directTicketActions';

/** Credential-free routing config shared by dashboard, Auto router and intake. */
export interface DirectTicketLaneConfig {queue:string;results:string;projects:{name:string;repository:string}[];}
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const sha=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
export function validateDirectTicketLane(raw:DirectTicketLaneConfig):DirectTicketLaneConfig {if(!raw||!path.isAbsolute(raw.queue)||!path.isAbsolute(raw.results)||path.resolve(raw.queue)===path.resolve(raw.results)||!Array.isArray(raw.projects)||raw.projects.length>50||raw.projects.some(p=>!p||typeof p.name!=='string'||!p.name||typeof p.repository!=='string'||!/^[-\w.]+\/[-\w.]+$/.test(p.repository))||new Set(raw.projects.map(p=>p.repository)).size!==raw.projects.length)throw new Error('Invalid direct ticket lane');return {queue:raw.queue,results:raw.results,projects:raw.projects.map(p=>({name:p.name,repository:p.repository}))};}
export function readDirectTicketLane(file:string):DirectTicketLaneConfig {const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>65536)throw new Error('Invalid direct ticket lane file');return validateDirectTicketLane(JSON.parse(fs.readFileSync(file,'utf8')));}
export function assertSeparateDirectLane(lane:DirectTicketLaneConfig|undefined,others:(string|undefined)[]){if(lane&&others.some(d=>d&&(path.resolve(d)===path.resolve(lane.queue)||path.resolve(d)===path.resolve(lane.results))))throw new Error('Direct ticket lane requires distinct private queue and receipt directories');}
export function directLaneMatches(lane:DirectTicketLaneConfig|undefined,action:{project:string;repository:string}):boolean {return !!lane?.projects.some(p=>p.name===action.project&&p.repository===action.repository)}
function protectedReceiptDirectory(dir:string){const s=fs.lstatSync(dir);if(!s.isDirectory()||(process.platform!=='win32'&&(s.uid!==0||(s.mode&0o022)!==0)))throw new Error('Direct receipt directory is not protected');}
export function directLaneReceipt(lane:DirectTicketLaneConfig|undefined,action:{id:string;project:string;repository:string;ticketPath:string;blobSha:string}):DirectTicketResult|undefined {if(!lane||!directLaneMatches(lane,action)||!uuid(action.id))return undefined;const file=path.join(lane.results,'direct-result-'+action.id+'.json');if(!fs.existsSync(file))return undefined;protectedReceiptDirectory(lane.results);const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>65536||(process.platform!=='win32'&&(stat.uid!==0||(stat.mode&0o022)!==0)))throw new Error('Invalid direct receipt');const r=JSON.parse(fs.readFileSync(file,'utf8')) as DirectTicketResult;if(r.id!==action.id||r.repository!==action.repository||r.ticketPath!==action.ticketPath||r.requestedBlobSha!==action.blobSha||!['committed','blocked'].includes(r.state)||!Number.isFinite(Date.parse(r.checkedAt))||r.state==='committed'&&(!sha(r.beforeBlobSha)||!sha(r.afterBlobSha)||!sha(r.baseSha)||!sha(r.commitSha)))throw new Error('Direct receipt identity mismatch');return r;}

/** Root-owned operator reconciliation of a legacy action whose original ticket moved.
 * It is deliberately NOT a direct assignment receipt or a code job authorization. */
export interface TicketReconciliation {id:string; repository:string; ticketPath:string; requestedBlobSha:string; targetPath:string; targetBlobSha:string; commitSha:string; checkedAt:string; message:string; agent?:string;}
export function directLaneReconciliation(lane:DirectTicketLaneConfig|undefined,action:{id:string;project:string;repository:string;ticketPath:string;blobSha:string}):TicketReconciliation|undefined {
 if(!lane||!directLaneMatches(lane,action)||!uuid(action.id))return undefined;
 const file=path.join(lane.results,'reconciled-'+action.id+'.json');
 if(!fs.existsSync(file))return undefined;
 protectedReceiptDirectory(lane.results);
 const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>65536||(process.platform!=='win32'&&(stat.uid!==0||(stat.mode&0o022)!==0)))throw new Error('Invalid reconciliation receipt');
 const r=JSON.parse(fs.readFileSync(file,'utf8')) as TicketReconciliation;
 if(r.id!==action.id||r.repository!==action.repository||r.ticketPath!==action.ticketPath||r.requestedBlobSha!==action.blobSha||!sha(r.targetBlobSha)||!sha(r.commitSha)||typeof r.targetPath!=='string'||!/^Tickets\/[\w .-]+\/[\w .-]+\.md$/.test(r.targetPath)||r.targetPath.split('/').some(v=>v==='.'||v==='..')||!Number.isFinite(Date.parse(r.checkedAt))||typeof r.message!=='string'||!r.message.trim()||r.message.length>1200||(r.agent!==undefined&&!['devin-cli','devin-cloud','claude-code','antigravity','codex','orchestrator'].includes(r.agent)))throw new Error('Reconciliation receipt identity mismatch');
 return r;
}