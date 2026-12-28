import * as fs from 'fs';
import * as path from 'path';
import type { BoardPlan } from '../scheduler/headlessBoardPlan';
import type { PortfolioSnapshotBoard } from './portfolioSnapshot';
import { ticketDetailKey } from './ticketDetails';

export type ScopePlanState='scope-ready'|'split'|'deferred'|'blocked';
export interface ScopePlanView {detailKey:string;repository:string;project:string;ticketId:string;state:ScopePlanState;checkedAt:string;severity:'good'|'warn'|'bad';reason:string;selectedPath?:string;}
export interface ScopePlanOverview {configured:boolean;available:boolean;rows:ScopePlanView[];counts:Record<ScopePlanState,number>;invalidRecords:number;staleRecords:number;partial:boolean;}
const RECORD=/^scope-plan-([a-f0-9]{64})\.json$/;
const SHA40=/^[a-f0-9]{40}$/;
const MAX_RECORDS=1000,MAX_ENTRIES=3000,MAX_RECORD_BYTES=8192;
const states=['scope-ready','split','deferred','blocked'];
const stringId=(v:unknown,max=120):v is string=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=max&&/^[\p{L}\p{N}][\p{L}\p{N} ._@/-]*$/u.test(v)&&!/(?:github_pat_|gh[pousr]_|cfat_|sk-|AIza|AKIA[A-Z0-9]{16}|[A-Za-z0-9_=-]{64,})/i.test(v);
const repo=(v:unknown):v is string=>stringId(v,180)&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)&&v.split('/').every(p=>p!=='.'&&p!=='..');
const time=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v)&&Number.isFinite(Date.parse(v))&&Date.parse(v)<=Date.now()+120000;
const proofId=(v:unknown):v is string=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=200&&!/[\x00-\x1f\x7f]/.test(v);
const unassigned=(v:unknown)=>v===null||v===undefined||(typeof v==='string'&&['','-','–','—','unassigned','none'].includes(v.trim().toLowerCase()));
/** The planner already verifies the tracked regular file. The projection independently constrains what path text may leave the coordinator. */
export function safeScopeSourcePath(v:unknown):v is string{
 if(typeof v!=='string'||v.length>240||v.trim()!==v||!/^.+\.(?:gd|py|ts|tsx|js|jsx|cs|dart|rs|go|java|kt|cpp|c|h|hpp)$/i.test(v))return false;
 const parts=v.split('/');
 return parts.length<=20&&parts.every(p=>p.length>0&&p.length<=100&&p.trim()===p&&/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/.test(p)&&!p.includes('..')&&!p.endsWith('.')&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)&&!/(?:^|[ ._-])(?:secrets?|credentials?|tokens?|passwords?|private[-_ ]?keys?|api[-_ ]?keys?)(?:[ ._-]|$)/i.test(p)&&!/(?:github_pat_|gh[pousr]_|cfat_|sk-|AIza|AKIA[A-Z0-9]{16}|[A-Za-z0-9_=-]{64,})/i.test(p));
}
function directory(dir:string):fs.Stats{
 const st=fs.lstatSync(dir);
 if(!path.isAbsolute(dir)||!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(dir)!==path.resolve(dir)||(process.platform!=='win32'&&(st.uid!==0||(st.mode&0o022)!==0)))throw Error('Unsafe scope receipt directory');
 return st;
}
function readRecord(file:string,dir:fs.Stats):any{
 const before=fs.lstatSync(file);
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size<1||before.size>MAX_RECORD_BYTES||(process.platform!=='win32'&&(before.uid!==dir.uid||before.uid!==0||(before.mode&0o022)!==0)))throw Error('Unsafe scope receipt');
 const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 try{
  const after=fs.fstatSync(fd);
  if(!after.isFile()||after.ino!==before.ino||after.dev!==before.dev||after.size!==before.size||after.nlink!==1)throw Error('Changing scope receipt');
  const data=Buffer.alloc(after.size+1);let amount=0;
  while(amount<data.length){const got=fs.readSync(fd,data,amount,data.length-amount,amount);if(!got)break;amount+=got;}
  if(amount!==after.size)throw Error('Changing scope receipt');
  const raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,amount)));
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Invalid scope receipt');
  return raw;
 }finally{fs.closeSync(fd)}
}
function entries(dir:string):{files:string[];partial:boolean}{
 const files:string[]=[];let count=0,partial=false;
 const handle=fs.opendirSync(dir);
 try{
  for(let entry=handle.readSync();entry;entry=handle.readSync()){
   if(++count>MAX_ENTRIES){partial=true;break;}
   if(RECORD.test(entry.name)){
    if(files.length===MAX_RECORDS){partial=true;continue;}
    files.push(entry.name);
   }
  }
 }finally{handle.closeSync();}
 return {files:files.sort(),partial};
}
function scopedTicket(boards:BoardPlan[],raw:any):boolean{
 const matching=boards.filter(b=>{
  const p=b as PortfolioSnapshotBoard;
  return p.repository===raw.repository&&p.board===raw.project;
 });
 if(matching.length!==1)return false;
 const board=matching[0] as PortfolioSnapshotBoard;
 if(board.source!=='snapshot'||board.mode!=='tickets'||board.writeEnabled!==true||board.repoStatus?.private!==true||board.revision!==raw.revision||!board.ticketRoot||!Array.isArray(board.tickets))return false;
 const tickets=board.tickets.filter(t=>t.id===raw.ticketId||t.detailKey===raw.detailKey);
 if(tickets.length!==1)return false;
 const ticket=tickets[0];
 if(ticket.id!==raw.ticketId||ticket.detailKey!==raw.detailKey||ticket.blobSha!==raw.blobSha||!unassigned(ticket.assignee)||!['ready','backlog'].includes(ticket.column.trim().toLowerCase())||!['ready','backlog'].includes(ticket.status.trim().toLowerCase())||board.blocked.some(b=>b.id===ticket.id)||ticketDetailKey(raw.repository,raw.revision,board.ticketRoot+'/'+ticket.ticketPath)!==raw.detailKey)return false;
 // Ready is determined by the portfolio's explicit eligibility queue, not merely a free-text status.
 const ready=board.ready.filter(t=>t.id===ticket.id||t.ticketPath===ticket.ticketPath);
 return ready.length===1&&ready[0].id===ticket.id&&ready[0].ticketPath===ticket.ticketPath;
}
const reasons:Record<ScopePlanState,string>={
 'scope-ready':'Scope suggestion reviewed independently · not assigned.',
 split:'Scope needs splitting; no assignment made.',
 deferred:'Scope planning deferred; no assignment made.',
 blocked:'Scope plan blocked; no assignment made.'
};
/** Read-only, bounded projection of root-owned scope evidence. It never reads source files, ticket Markdown or planner output. */
export function readScopePlans(scopeDirectory?:string,boards:BoardPlan[]=[],otherDirectories:string[]=[]):ScopePlanOverview{
 const out:ScopePlanOverview={configured:!!scopeDirectory,available:false,rows:[],counts:{'scope-ready':0,split:0,deferred:0,blocked:0},invalidRecords:0,staleRecords:0,partial:false};
 if(!scopeDirectory)return out;
 try{
  if(otherDirectories.some(d=>path.resolve(d)===path.resolve(scopeDirectory)))throw Error('Scope receipt directory must be separate');
  const dir=directory(scopeDirectory),files=entries(scopeDirectory);out.partial=files.partial;
  for(const name of files.files){
   try{
    const key=name.match(RECORD)?.[1];const raw=readRecord(path.join(scopeDirectory,name),dir);
    if(raw.schemaVersion!==1||raw.detailKey!==key||!repo(raw.repository)||!stringId(raw.project)||!stringId(raw.ticketId,80)||typeof raw.revision!=='string'||!SHA40.test(raw.revision)||typeof raw.blobSha!=='string'||!SHA40.test(raw.blobSha)||!states.includes(raw.state)||!time(raw.checkedAt))throw Error('Invalid scope receipt');
    if(!scopedTicket(boards,raw)){out.staleRecords++;continue;}
    if(raw.state==='scope-ready'&&(!safeScopeSourcePath(raw.selectedPath)||!proofId(raw.planningSessionId)||!proofId(raw.reviewSessionId)||raw.planningSessionId===raw.reviewSessionId))throw Error('Unverified scope suggestion');
    const state=raw.state as ScopePlanState;
    const row:ScopePlanView={detailKey:raw.detailKey,repository:raw.repository,project:raw.project,ticketId:raw.ticketId,state,checkedAt:raw.checkedAt,severity:state==='scope-ready'?'good':state==='blocked'?'bad':'warn',reason:reasons[state],...(state==='scope-ready'?{selectedPath:raw.selectedPath}:{})};
    out.rows.push(row);out.counts[state]++;
   }catch{out.invalidRecords++}
  }
  out.rows.sort((a,b)=>Date.parse(b.checkedAt)-Date.parse(a.checkedAt)||a.detailKey.localeCompare(b.detailKey));out.available=true;
 }catch{/* An unavailable scope directory is not an empty plan queue. */}
 return out;
}
