import * as fs from 'fs';
import * as path from 'path';
import type { BoardPlan } from '../scheduler/headlessBoardPlan';
import type { PortfolioSnapshotBoard } from './portfolioSnapshot';
import type { TicketAction } from './ticketActions';

export type ExecutionStatus='queued'|'deferred'|'blocked'|'candidate-ready'|'draft-published'|'tests-verified';
export interface CodePublicationView {state:'draft-published'|'deferred'|'blocked';checkedAt:string;severity:'warn'|'bad';reason:string;url?:string;}
export interface CodeTestView {state:'tests-verified'|'awaiting-tests'|'blocked'|'no-policy';checkedAt:string;severity:'good'|'warn'|'bad';reason:string;}
export interface ExecutionJobView {
 id:string;status:ExecutionStatus;stage:'intake'|'runner'|'publication'|'tests';severity:'neutral'|'warn'|'bad'|'good';
 updatedAt:string;createdAt?:string;project?:string;repository?:string;ticketId?:string;detailKey?:string;
 provider?:'devin-cli';model?:'swe-2-1-medium';reason?:string;candidateReviewed?:boolean;publication?:CodePublicationView;tests?:CodeTestView;
}
export interface ExecutionJobOverview {
 configured:boolean;available:boolean;runnerResultsConfigured:boolean;runnerResultsAvailable:boolean;publicationReceiptsConfigured:boolean;publicationReceiptsAvailable:boolean;testReceiptsConfigured:boolean;testReceiptsAvailable:boolean;
 rows:ExecutionJobView[];counts:Record<ExecutionStatus,number>;invalidRecords:number;partial:boolean;
}
const MAX_RECORDS=1000,MAX_ENTRIES=3000;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX64=/^[a-f0-9]{64}$/;
const HEX40=/^[a-f0-9]{40}$/;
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
const expectedPublication=/^code-publication-([a-f0-9-]{36})\.json$/;
const expectedTest=/^code-test-([a-f0-9-]{36})\.json$/;
const positiveId=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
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
export function readExecutionJobs(jobDirectory?:string,codeResults?:string,boards:BoardPlan[]=[],actions:Pick<TicketAction,'id'|'kind'|'project'|'repository'|'ticketPath'>[]=[],codePublications?:string,codeTests?:string):ExecutionJobOverview{
 const out:ExecutionJobOverview={configured:!!jobDirectory,available:false,runnerResultsConfigured:!!codeResults,runnerResultsAvailable:false,publicationReceiptsConfigured:!!codePublications,publicationReceiptsAvailable:false,testReceiptsConfigured:!!codeTests,testReceiptsAvailable:false,rows:[],counts:{queued:0,deferred:0,blocked:0,'candidate-ready':0,'draft-published':0,'tests-verified':0},invalidRecords:0,partial:false};
 if(!jobDirectory)return out;
 try{
  const dir=guardedDirectory(jobDirectory);
  const names=entries(jobDirectory,/^(?:job|deferred)-[a-f0-9-]{36}\.json$/);out.partial=names.partial;
  const rows=new Map<string,ExecutionJobView>(),knownQueue=new Set<string>();
  const jobIdentity=new Map<string,{repository:string;project:string;revision:string}>(),candidateProof=new Map<string,{implementationSessionId:string;reviewSessionId:string;checkedAt:string}>();
  const publicationProof=new Map<string,{baseSha:string;headSha:string;checkedAt:string}>();
  for(const name of names.files){
   if(!expectedJob.test(name))continue;
   try{
    const id=readId(name,expectedJob);
    knownQueue.add(id); // A corrupt queue record must not resurrect an earlier deferral as current.
    const raw=readRecord(path.join(jobDirectory,name),dir,128*1024);
    if(raw.schemaVersion!==1||raw.id!==id||raw.actionId!==id||raw.state!=='queued'||raw.requiresLiveFreeEntitlement!==true||raw.provider!=='devin-cli'||raw.model!=='swe-2-1-medium'||!time(raw.createdAt)||!repo(raw.repository)||!label(raw.project)||!label(raw.ticketId,80)||typeof raw.ticketPath!=='string'||raw.ticketPath.length>500)throw Error('Invalid queue record');
    if(typeof raw.revision==='string'&&HEX40.test(raw.revision))jobIdentity.set(id,{repository:raw.repository,project:raw.project,revision:raw.revision});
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
      if(status==='candidate-ready')candidateProof.set(id,{implementationSessionId:raw.implementationSessionId,reviewSessionId:raw.reviewSessionId,checkedAt:raw.checkedAt});
      rows.set(id,{...queued,status,...(status==='candidate-ready'?{candidateReviewed:true}:{}),stage:'runner',updatedAt:raw.checkedAt,severity:status==='blocked'?'bad':status==='deferred'?'warn':'good',reason:status==='candidate-ready'?'Candidate independently reviewed. No PR or merge is recorded here.':status==='blocked'?'Runner validation blocked this candidate.':'Runner deferred execution; no active session is inferred.'});
     }catch{out.invalidRecords++}
    }
    out.runnerResultsAvailable=true;
   }catch{/* Result data unavailable, not proof of no results. Keep coordinator state. */}
  }
  if(codePublications){
   try{
    if(!codeResults||path.resolve(codePublications)===path.resolve(jobDirectory)||path.resolve(codePublications)===path.resolve(codeResults))throw Error('Publication receipt directory must be separate');
    const publicationDir=guardedDirectory(codePublications),publications=entries(codePublications,expectedPublication);out.partial ||= publications.partial;
    for(const name of publications.files){
     try{
      const id=readId(name,expectedPublication),candidate=rows.get(id),identity=jobIdentity.get(id),proof=candidateProof.get(id);
      // A receipt cannot establish candidate review, replace code review, or create a standalone job.
      if(!candidate||candidate.status!=='candidate-ready'||!candidate.candidateReviewed||!identity||!proof||!privateBoard(boards,identity.repository,identity.project))throw Error('Unverified candidate publication');
      const raw=readRecord(path.join(codePublications,name),publicationDir,8192);
      if(raw.schemaVersion!==1||raw.id!==id||!['draft-published','deferred','blocked'].includes(raw.state)||!time(raw.checkedAt)||Date.parse(raw.checkedAt)<Date.parse(proof.checkedAt)||(raw.repository!==undefined&&raw.repository!==identity.repository)||(raw.implementationSessionId!==undefined&&raw.implementationSessionId!==proof.implementationSessionId)||(raw.reviewSessionId!==undefined&&raw.reviewSessionId!==proof.reviewSessionId))throw Error('Invalid publication receipt');
      if(raw.state==='draft-published'){
       const prefix='https://github.com/'+identity.repository+'/pull/';
       if(typeof raw.baseSha!=='string'||!HEX40.test(raw.baseSha)||raw.baseSha!==identity.revision||typeof raw.headSha!=='string'||!HEX40.test(raw.headSha)||raw.headSha===raw.baseSha||typeof raw.url!=='string'||!raw.url.startsWith(prefix)||!/^\d{1,15}$/.test(raw.url.slice(prefix.length))||raw.url.slice(prefix.length).startsWith('0'))throw Error('Unverified draft target');
       publicationProof.set(id,{baseSha:raw.baseSha,headSha:raw.headSha,checkedAt:raw.checkedAt});
       const publication:CodePublicationView={state:'draft-published',checkedAt:raw.checkedAt,severity:'warn',reason:'Draft PR · awaiting tests; not merged.',url:raw.url};
       rows.set(id,{...candidate,repository:identity.repository,status:'draft-published',stage:'publication',updatedAt:raw.checkedAt,severity:'warn',reason:publication.reason,publication});
      }else{
       // Retain the candidate-reviewed state even when the publication attempt did not proceed.
       const blocked=raw.state==='blocked';
       const publication:CodePublicationView={state:raw.state,checkedAt:raw.checkedAt,severity:blocked?'bad':'warn',reason:blocked?'Draft publication blocked; independently reviewed candidate retained.':'Draft publication deferred; independently reviewed candidate retained.'};
       rows.set(id,{...candidate,stage:'publication',updatedAt:raw.checkedAt,publication});
      }
     }catch{out.invalidRecords++}
    }
    out.publicationReceiptsAvailable=true;
   }catch{/* No receipt data is not evidence that publication did not happen. */}
  }
  if(codeTests){
   try{
    if(!codeResults||!codePublications||new Set([jobDirectory,codeResults,codePublications,codeTests].map(p=>path.resolve(p))).size!==4)throw Error('Test receipt directory must be separate');
    const testDir=guardedDirectory(codeTests),tests=entries(codeTests,expectedTest);out.partial ||= tests.partial;
    for(const name of tests.files){
     try{
      const id=readId(name,expectedTest),draft=rows.get(id),proof=publicationProof.get(id);
      // A test receipt is not a standalone job, a publication receipt or evidence of merge.
      if(!draft||draft.status!=='draft-published'||draft.publication?.state!=='draft-published'||!draft.candidateReviewed||!proof)throw Error('Unverified draft test');
      const raw=readRecord(path.join(codeTests,name),testDir,8192);
      if(raw.schemaVersion!==1||raw.id!==id||!['tests-verified','awaiting-tests','blocked','no-policy'].includes(raw.state)||!time(raw.checkedAt)||Date.parse(raw.checkedAt)<Date.parse(proof.checkedAt)||(raw.headSha!==undefined&&raw.headSha!==proof.headSha)||(raw.baseSha!==undefined&&raw.baseSha!==proof.baseSha))throw Error('Invalid test receipt');
      if(raw.state==='tests-verified'){
       if(raw.headSha!==proof.headSha||raw.baseSha!==proof.baseSha||!proofId(raw.testSessionId)||!positiveId(raw.runId)||!positiveId(raw.jobId)||!positiveId(raw.checkRunId)||!time(raw.startedAt)||!time(raw.finishedAt)||Date.parse(raw.startedAt)>Date.parse(raw.finishedAt)||Date.parse(raw.finishedAt)>Date.parse(raw.checkedAt))throw Error('Unverified exact-head test evidence');
       const tests:CodeTestView={state:'tests-verified',checkedAt:raw.checkedAt,severity:'good',reason:'Tests verified · not merged.'};
       rows.set(id,{...draft,status:'tests-verified',stage:'tests',updatedAt:raw.checkedAt,severity:'good',reason:tests.reason,tests});
      }else{
       // Retain independently reviewed candidate and verified draft facts.
       const blocked=raw.state==='blocked',noPolicy=raw.state==='no-policy';
       const tests:CodeTestView={state:raw.state,checkedAt:raw.checkedAt,severity:blocked||noPolicy?'bad':'warn',reason:blocked?'CI verification blocked; draft PR retained.':noPolicy?'No verified test policy; draft PR retained.':'Awaiting verified CI tests; draft PR retained.'};
       rows.set(id,{...draft,stage:'tests',updatedAt:raw.checkedAt,tests});
      }
     }catch{out.invalidRecords++}
    }
    out.testReceiptsAvailable=true;
   }catch{/* No receipt data is not evidence that CI has not run. */}
  }
  out.rows=[...rows.values()].sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt)||a.id.localeCompare(b.id));
  for(const row of out.rows)out.counts[row.status]++;
 }catch{/* Missing or unsafe job directory is unavailable, not an empty queue. */}
 return out;
}
