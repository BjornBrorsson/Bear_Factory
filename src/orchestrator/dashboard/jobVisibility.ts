import * as fs from 'fs';
import * as path from 'path';
import type { BoardPlan } from '../scheduler/headlessBoardPlan';
import type { PortfolioSnapshotBoard } from './portfolioSnapshot';
import type { TicketAction } from './ticketActions';

export type ExecutionStatus='queued'|'deferred'|'blocked'|'candidate-ready';
export interface ExecutionJobView {
 id:string;status:ExecutionStatus;stage:'intake'|'runner';severity:'neutral'|'warn'|'bad'|'good';
 updatedAt:string;createdAt?:string;project?:string;repository?:string;ticketId?:string;detailKey?:string;
 provider?:'devin-cli';model?:'swe-2-1-medium';reason?:string;
}
export interface ExecutionJobOverview {
 configured:boolean;available:boolean;runnerResultsConfigured:boolean;runnerResultsAvailable:boolean;
 rows:ExecutionJobView[];counts:Record<ExecutionStatus,number>;invalidRecords:number;partial:boolean;
}
const MAX_RECORDS=1000,MAX_ENTRIES=3000;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX64=/^[a-f0-9]{64}$/;
function time(v:unknown):v is string {return typeof v==='string'&&v.length<=40&&Number.isFinite(Date.parse(v))&&Date.parse(v)<=Date.now()+120000;}
function label(v:unknown,max=120):v is string{
 return typeof v==='string'&&v.length>0&&v.length<=max&&v.trim()===v&&/^[\p{L}\p{N}][\p{L}\p{N} ._@/-]*$/u.test(v)&&!/(?:github_pat_|gh[pousr]_|cfat_|sk-|AIza|AKIA[A-Z0-9]{16}|[A-Za-z0-9_=-]{64,})/i.test(v);
}
function repo(v:unknown):v is string{return label(v,180)&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)&&v.split('/').every(p=>p!=='.'&&p!=='..');}
function guardedDirectory(dir:string):fs.Stats{
 const st=fs.lstatSync(dir);
 if(!path.isAbsolute(dir)||!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(dir)!==path.resolve(dir)||(process.platform!=='win32'&&(st.mode&0o022)!==0))throw Error('Unsafe execution metadata directory');
 return st;
}
function readRecord(file:string,dir:fs.Stats,max:number):any{
 const before=fs.lstatSync(file);
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size<1||before.size>max||(process.platform!=='win32'&&(before.uid!==dir.uid||(before.mode&0o022)!==0)))throw Error('Unsafe execution metadata');
 const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 try{
  const after=fs.fstatSync(fd);
  if(!after.isFile()||after.ino!==before.ino||after.dev!==before.dev||after.size!==before.size||after.nlink!==1)throw Error('Changing execution metadata');
  const data=Buffer.alloc(after.size+1);let amount=0;
  while(amount<data.length){const got=fs.readSync(fd,data,amount,data.length-amount,amount);if(!got)break;amount+=got;}
  if(amount!==after.size)throw Error('Changing execution metadata');
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,amount)));
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid execution metadata');
  return value;
 }finally{fs.closeSync(fd)}
}
function entries(dir:string,pattern:RegExp):{files:string[];partial:boolean}{
 const files:string[]=[];let count=0,partial=false;
 const handle=fs.opendirSync(dir);
 try{
  for(let entry=handle.readSync();entry;entry=handle.readSync()){
   if(++count>MAX_ENTRIES){partial=true;break;}
   if(pattern.test(entry.name)){
    if(files.length===MAX_RECORDS){partial=true;continue;}
    // Non-regular matching entries are included and rejected by readRecord.
    files.push(entry.name);
   }
  }
 }finally{handle.closeSync();}
 return {files:files.sort(),partial};
}
const proofId=(v:unknown):v is string=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=200&&!/[\x00-\x1f\x7f]/.test(v);
const expectedJob=/^job-([a-f0-9-]{36})\.json$/;
const expectedDeferred=/^deferred-([a-f0-9-]{36})\.json$/;
const expectedResult=/^code-result-([a-f0-9-]{36})\.json$/;
function readId(name:string,pattern:RegExp):string{
 const id=name.match(pattern)?.[1];if(!id||!UUID.test(id))throw Error('Invalid execution record ID');return id;
}
function privateBoard(boards:BoardPlan[],repository:unknown,project:unknown):PortfolioSnapshotBoard|undefined{
 if(!repo(repository)||!label(project))return;
 const matching=boards.filter(b=>{
  const row=b as PortfolioSnapshotBoard;
  return row.repository===repository&&row.board===project&&row.mode==='tickets'&&row.repoStatus?.private===true;
 });
 return matching.length===1?matching[0] as PortfolioSnapshotBoard:undefined;
}
function ticketMetadata(boards:BoardPlan[],repository:unknown,project:unknown,ticketPath:unknown,ticketId?:unknown):Partial<ExecutionJobView>{
 const board=privateBoard(boards,repository,project);
 if(!board||typeof ticketPath!=='string'||ticketPath.length>500)return {};
 const matches=board.tickets?.filter(t=>board.ticketRoot+'/'+t.ticketPath===ticketPath&&(ticketId===undefined||t.id===ticketId))||[];
 if(matches.length!==1||!label(matches[0].id,80))return {};
 const t=matches[0];
 return {project:board.board,repository:board.repository,ticketId:t.id,...(typeof t.detailKey==='string'&&HEX64.test(t.detailKey)?{detailKey:t.detailKey}:{})};
}
/** Never return raw deferral or runner messages. Only translate known categories into fixed labels. */
function intakeReason(v:unknown):string{
 if(typeof v!=='string'||v.length>1000)return 'Eligibility check deferred.';
 if(/(?:embedded credential|credential, production|human-gated|human\/product|sensitive)/i.test(v))return 'Human or sensitive-work gate.';
 if(/(?:offline|free[- ]local|free local|paid or external)/i.test(v))return 'Free runner eligibility unavailable.';
 if(/(?:dependent|dependency|concurrent|already ongoing|open pull request|conflicting work)/i.test(v))return 'Dependency or concurrent work requires reconciliation.';
 if(/(?:review|publication|assignment receipt|merged assignment)/i.test(v))return 'Assignment or independent review evidence is not current.';
 if(/(?:snapshot|synchroniz|ticket cache|current exact ticket detail|repository is not uniquely|duplicate ticket ID)/i.test(v))return 'Portfolio or exact ticket evidence is not current.';
 if(/(?:acceptance|objective|split the work|sufficiently objective)/i.test(v))return 'Technical acceptance scope needs clarification.';
 return 'Eligibility check deferred.';
}
export function readExecutionJobs(jobDirectory?:string,codeResults?:string,boards:BoardPlan[]=[],actions:Pick<TicketAction,'id'|'kind'|'project'|'repository'|'ticketPath'>[]=[]):ExecutionJobOverview{
 const out:ExecutionJobOverview={configured:!!jobDirectory,available:false,runnerResultsConfigured:!!codeResults,runnerResultsAvailable:false,rows:[],counts:{queued:0,deferred:0,blocked:0,'candidate-ready':0},invalidRecords:0,partial:false};
 if(!jobDirectory)return out;
 try{
  const dir=guardedDirectory(jobDirectory);
  const names=entries(jobDirectory,/^(?:job|deferred)-[a-f0-9-]{36}\.json$/);out.partial=names.partial;
  const rows=new Map<string,ExecutionJobView>(),knownQueue=new Set<string>();
  for(const name of names.files){
   if(!expectedJob.test(name))continue;
   try{
    const id=readId(name,expectedJob);
    knownQueue.add(id); // A corrupt queue record must not resurrect an earlier deferral as current.
    const raw=readRecord(path.join(jobDirectory,name),dir,128*1024);
    if(raw.schemaVersion!==1||raw.id!==id||raw.actionId!==id||raw.state!=='queued'||raw.requiresLiveFreeEntitlement!==true||raw.provider!=='devin-cli'||raw.model!=='swe-2-1-medium'||!time(raw.createdAt)||!repo(raw.repository)||!label(raw.project)||!label(raw.ticketId,80)||typeof raw.ticketPath!=='string'||raw.ticketPath.length>500)throw Error('Invalid queue record');
    rows.set(id,{id,status:'queued',stage:'intake',severity:'neutral',updatedAt:raw.createdAt,createdAt:raw.createdAt,provider:'devin-cli',model:'swe-2-1-medium',reason:'Intake queued. Live runner eligibility still required.',...ticketMetadata(boards,raw.repository,raw.project,raw.ticketPath,raw.ticketId)});
   }catch{out.invalidRecords++}
  }
  for(const name of names.files){
   if(!expectedDeferred.test(name))continue;
   try{
    const id=readId(name,expectedDeferred);if(knownQueue.has(id)||fs.existsSync(path.join(jobDirectory,'job-'+id+'.json')))continue;
    const raw=readRecord(path.join(jobDirectory,name),dir,8192);
    if(raw.schemaVersion!==1||raw.id!==id||raw.state!=='deferred'||!time(raw.checkedAt))throw Error('Invalid deferral');
    const associated=actions.filter(a=>a.id===id&&a.kind==='assign');
    const metadata=associated.length===1?ticketMetadata(boards,associated[0].repository,associated[0].project,associated[0].ticketPath):{};
    rows.set(id,{id,status:'deferred',stage:'intake',severity:'warn',updatedAt:raw.checkedAt,reason:intakeReason(raw.reason),...metadata});
   }catch{out.invalidRecords++}
  }
  out.available=true;
  if(codeResults){
   try{
    if(path.resolve(codeResults)===path.resolve(jobDirectory))throw Error('Result directory must be separate');
    const resultDir=guardedDirectory(codeResults),results=entries(codeResults,expectedResult);out.partial ||= results.partial;
    for(const name of results.files){
     try{
      const id=readId(name,expectedResult),queued=rows.get(id);
      // A runner record alone is not evidence that the coordinator authorized any job.
      if(!queued||queued.status!=='queued')throw Error('Orphaned runner result');
      const raw=readRecord(path.join(codeResults,name),resultDir,8192);
      if(raw.schemaVersion!==1||raw.id!==id||!['deferred','blocked','candidate-ready'].includes(raw.state)||!time(raw.checkedAt)||Date.parse(raw.checkedAt)<Date.parse(queued.createdAt!))throw Error('Invalid runner result');
      if(raw.state==='candidate-ready'&&(!proofId(raw.implementationSessionId)||!proofId(raw.reviewSessionId)||raw.implementationSessionId===raw.reviewSessionId))throw Error('Unverified independent review');
      const status:ExecutionStatus=raw.state;
      rows.set(id,{...queued,status,stage:'runner',updatedAt:raw.checkedAt,severity:status==='blocked'?'bad':status==='deferred'?'warn':'good',reason:status==='candidate-ready'?'Candidate independently reviewed. No PR or merge is recorded here.':status==='blocked'?'Runner validation blocked this candidate.':'Runner deferred execution; no active session is inferred.'});
     }catch{out.invalidRecords++}
    }
    out.runnerResultsAvailable=true;
   }catch{/* Result data unavailable, not proof of no results. Keep coordinator state. */}
  }
  out.rows=[...rows.values()].sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt)||a.id.localeCompare(b.id));
  for(const row of out.rows)out.counts[row.status]++;
 }catch{/* Missing or unsafe job directory is unavailable, not an empty queue. */}
 return out;
}
