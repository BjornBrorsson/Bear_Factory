import * as fs from 'fs';
import * as path from 'path';
import {randomUUID} from 'crypto';
import type {ExecutionJobSpec} from '../dashboard/jobIntake';
import {credential,github,GitHubError} from '../dashboard/ticketPublisher';
import {CodeCandidateEvidence,CodeCandidateResult,jobValid,liveBase,verifiedText} from './codeCandidateWorker';
import {CodeDraftConfig,CodeDraftProject,CodeDraftResult,verifyCandidate} from './codeDraftPublisher';

const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const n=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const time=(v:unknown)=>typeof v==='string'?Date.parse(v):NaN;
type State='tests-verified'|'awaiting-tests'|'blocked'|'no-policy';
export interface CodeTestPolicy {repository:string;sourcePrefix:string;extension:string;workflowId:number;workflowPath:string;workflowBlobSha:string;jobName:string;testStepName:string;}
export interface CodeTestResult {schemaVersion:1;id:string;state:State;checkedAt:string;message:string;headSha?:string;baseSha?:string;testSessionId?:string;runId?:number;jobId?:number;checkRunId?:number;testName?:string;startedAt?:number;finishedAt?:number;}
export interface CodeTestConfig extends CodeDraftConfig {verifyTestsEnabled:boolean;testsDirectory:string;testPolicies:CodeTestPolicy[];}
type Read=(suffix:string)=>Promise<any>;
const out=(id:string,state:State,message:string,extra:Partial<CodeTestResult>={}):CodeTestResult=>({schemaVersion:1,id,state,message,checkedAt:new Date().toISOString(),...extra});
function policyValid(p:CodeTestPolicy){
 return !!p&&typeof p.repository==='string'&&typeof p.sourcePrefix==='string'&&/^[\w.-]+(?:\/[\w.-]+)*\/$/.test(p.sourcePrefix)&&typeof p.extension==='string'&&/^\.[a-z]+$/.test(p.extension)&&n(p.workflowId)&&/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(p.workflowPath)&&sha(p.workflowBlobSha)&&typeof p.jobName==='string'&&p.jobName.length>0&&p.jobName.length<150&&typeof p.testStepName==='string'&&p.testStepName.length>0&&p.testStepName.length<150;
}
function exactDraft(pr:any,job:ExecutionJobSpec,draft:CodeDraftResult){
 return typeof pr.draft==='boolean'&&pr.state==='open'&&pr.merged!==true&&pr.html_url===draft.url&&pr.head?.sha===draft.headSha&&pr.head?.ref==='factory/code-'+job.id.toLowerCase()&&pr.head?.repo?.full_name===job.repository&&pr.base?.sha===job.revision&&pr.base?.ref===job.baseBranch&&pr.base?.repo?.full_name===job.repository;
}
function fullList<T>(r:any,key:string):T[]{
 if(!r||!Array.isArray(r[key])||!Number.isSafeInteger(r.total_count)||r.total_count!==r[key].length||r.total_count>=100)throw new Error('GitHub inventory incomplete');return r[key];
}
/** Read-only verification of a real existing CI test: exact workflow blob, workflow ID,
 * exact draft PR head/base, actual completed Actions job AND test step, and matching GitHub
 * Actions check run. Does not dispatch workflows, mark ready, approve or merge. */
export async function verifyCodeDraftTests(params:{job:ExecutionJobSpec;project:CodeDraftProject;candidate:CodeCandidateEvidence;candidateStatus:CodeCandidateResult;draft:CodeDraftResult;policies:CodeTestPolicy[];read:Read}):Promise<CodeTestResult>{
 const {job,project,candidate,candidateStatus,draft,policies,read}=params;
 try{
  if(!jobValid(job)||draft.schemaVersion!==1||draft.id!==job.id||draft.state!=='draft-published'||draft.baseSha!==job.revision||!sha(draft.headSha)||draft.headSha===draft.baseSha||draft.implementationSessionId!==candidate.implementationSessionId||draft.reviewSessionId!==candidate.reviewSessionId||typeof draft.url!=='string'||!draft.url.startsWith('https://github.com/'+job.repository+'/pull/')||!/^[1-9]\d*$/.test(draft.url.slice(('https://github.com/'+job.repository+'/pull/').length)))throw new Error('Draft identity not verified');
  verifyCandidate(job,project,candidate,candidateStatus);
  const scope={headSha:draft.headSha,baseSha:draft.baseSha};
  const matches=policies.filter(p=>policyValid(p)&&p.repository===job.repository&&candidate.path.startsWith(p.sourcePrefix)&&candidate.path.endsWith(p.extension));
  if(matches.length!==1||/(?:^|\/)(?:test|tests|spec|specs)(?:\/|[._-]|$)|(?:test|spec)\.[A-Za-z]+$/i.test(candidate.path))return out(job.id,'no-policy','No audited automated test policy for this source path. Independent tests are still required.',scope);
  const policy=matches[0];
  if(!project.workflowProof.some(w=>w.path===policy.workflowPath&&w.sha===policy.workflowBlobSha))throw new Error('CI policy not pinned to audited workflow');
  const baseTree=await liveBase(job,project,read);
  const head=await read('/git/commits/'+draft.headSha);
  if(head.sha!==draft.headSha||!sha(head.tree?.sha)||!Array.isArray(head.parents)||head.parents.length!==1||head.parents[0]?.sha!==job.revision)throw new Error('Draft commit not bound to exact base');
  const baseWorkflow=await verifiedText(read,baseTree,policy.workflowPath,30*1024);
  const headWorkflow=await verifiedText(read,head.tree.sha,policy.workflowPath,30*1024);
  if(baseWorkflow.sha!==policy.workflowBlobSha||headWorkflow.sha!==policy.workflowBlobSha)throw new Error('Workflow definition changed from audited blob');
  const currentCode=await verifiedText(read,head.tree.sha,candidate.path,30*1024);
  if(currentCode.sha!==candidate.candidateBlobSha||currentCode.text!==candidate.after)throw new Error('Draft code differs from approved candidate');
  const number=Number(draft.url.slice(('https://github.com/'+job.repository+'/pull/').length)),pr=await read('/pulls/'+number);
  if(!n(number)||pr.number!==number||!exactDraft(pr,job,draft))throw new Error('Draft PR changed or closed');
  const workflow=await read('/actions/workflows/'+policy.workflowId);
  if(workflow.id!==policy.workflowId||workflow.path!==policy.workflowPath||workflow.state!=='active')throw new Error('Active workflow identity not verified');
  const rs=fullList<any>(await read('/actions/workflows/'+policy.workflowId+'/runs?event=pull_request&head_sha='+draft.headSha+'&per_page=100'),'workflow_runs');
  const eligible=rs.filter(r=>r.workflow_id===policy.workflowId&&r.event==='pull_request'&&r.head_sha===draft.headSha&&r.head_branch==='factory/code-'+job.id.toLowerCase()&&r.repository?.full_name===job.repository&&r.head_repository?.full_name===job.repository&&Array.isArray(r.pull_requests)&&r.pull_requests.some((p:any)=>p.number===number&&p.head?.sha===draft.headSha&&p.base?.sha===job.revision)&&n(r.id)&&n(r.run_attempt)&&Number.isFinite(time(r.created_at))&&time(r.created_at)>=candidate.implementationFinishedAt);
  if(!eligible.length)return out(job.id,'awaiting-tests','No exact pull-request workflow run yet. Waiting for the existing CI workflow.',scope);
  eligible.sort((a,b)=>time(b.created_at)-time(a.created_at)||b.id-a.id||b.run_attempt-a.run_attempt);
  const run=eligible[0];
  if(run.status!=='completed')return out(job.id,'awaiting-tests','The exact audited workflow is still running.',scope);
  if(run.conclusion!=='success')return out(job.id,'blocked','The exact audited workflow did not succeed. No merge is permitted.',scope);
  const jobs=fullList<any>(await read('/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100'),'jobs');
  const selected=jobs.filter(j=>j.name===policy.jobName&&j.run_id===run.id&&j.head_sha===draft.headSha);
  if(selected.length!==1)throw new Error('Exact Actions test job missing or ambiguous');
  const testJob=selected[0];
  if(!n(testJob.id)||testJob.status!=='completed'||testJob.conclusion!=='success'||!Array.isArray(testJob.steps))return out(job.id,'blocked','The required Actions test job was skipped, failed or incomplete.',scope);
  const steps=testJob.steps.filter((s:any)=>s.name===policy.testStepName);
  if(steps.length!==1||steps[0].status!=='completed'||steps[0].conclusion!=='success')return out(job.id,'blocked','Required test step did not actually complete successfully.',scope);
  const step=steps[0],startedAt=time(step.started_at),finishedAt=time(step.completed_at);
  if(!Number.isFinite(startedAt)||!Number.isFinite(finishedAt)||finishedAt<startedAt||startedAt<candidate.implementationFinishedAt)throw new Error('Test timing invalid');
  const prefix='https://api.github.com/repos/'+job.repository+'/check-runs/';
  if(typeof testJob.check_run_url!=='string'||!testJob.check_run_url.startsWith(prefix)||!/^[1-9]\d*$/.test(testJob.check_run_url.slice(prefix.length)))throw new Error('Check run URL missing exact repo identity');
  const checkId=Number(testJob.check_run_url.slice(prefix.length));if(!n(checkId))throw new Error('Check run ID invalid');
  const check=await read('/check-runs/'+checkId);
  if(check.id!==checkId||check.app?.slug!=='github-actions'||check.head_sha!==draft.headSha||check.name!==policy.jobName||check.status!=='completed'||check.conclusion!=='success')return out(job.id,'blocked','Exact GitHub Actions check has not passed.',scope);
  await liveBase(job,project,read);
  const freshPr=await read('/pulls/'+number);if(!exactDraft(freshPr,job,draft))throw new Error('Draft changed during verification');
  return out(job.id,'tests-verified','The pinned real CI test step and GitHub Actions check both passed on the exact draft revision. No merge was performed.',{...scope,testSessionId:'github-actions-'+run.id+'-'+run.run_attempt+'-'+testJob.id,runId:run.id,jobId:testJob.id,checkRunId:checkId,testName:policy.testStepName,startedAt,finishedAt});
 }catch(e){if(e instanceof GitHubError&&e.status===403)return out(uuid(job?.id)?job.id:'invalid','awaiting-tests','GitHub Checks or Actions read permission is unavailable. No test receipt or merge.');return out(uuid(job?.id)?job.id:'invalid','blocked','Exact draft, workflow, source or test evidence could not be verified. No merge.');}
}
function dir(p:string){const s=fs.lstatSync(p);if(!path.isAbsolute(p)||!s.isDirectory()||(s.mode&0o022)!==0)throw new Error('Invalid coordinator directory');}
function record<T>(p:string,limit:number,rootOnly=false):T{const s=fs.lstatSync(p);if(!s.isFile()||s.size>limit||(s.mode&0o022)!==0||(rootOnly&&s.uid!==0))throw new Error('Invalid coordinator file');return JSON.parse(fs.readFileSync(p,'utf8')) as T;}
function write(p:string,value:CodeTestResult){const t=p+'.'+randomUUID()+'.tmp';fs.writeFileSync(t,JSON.stringify(value),{mode:0o640,flag:'wx'});fs.renameSync(t,p);}
export async function processCodeTestQueue(config:CodeTestConfig):Promise<number>{
 if(process.platform!=='linux'||process.getuid?.()!==0||config.schemaVersion!==1||config.verifyTestsEnabled!==true||!Array.isArray(config.projects)||!Array.isArray(config.testPolicies)||config.testPolicies.length>25||config.testPolicies.some(p=>!policyValid(p)))throw new Error('Code test verifier not enabled');
 const dirs=[config.jobsDirectory,config.resultsDirectory,config.evidenceDirectory,config.publicationsDirectory,config.testsDirectory];if(new Set(dirs.map(p=>path.resolve(p))).size!==5)throw new Error('Distinct coordinator directories required');
 dirs.forEach(dir);if(fs.lstatSync(config.evidenceDirectory).uid!==0||(fs.lstatSync(config.evidenceDirectory).mode&0o077)!==0||fs.lstatSync(config.testsDirectory).uid!==0)throw new Error('Protected root-owned result directories required');
 const getLast=(entry:string)=>{try{return fs.lstatSync(path.join(config.testsDirectory,'code-test-'+entry.slice(17,-5)+'.json')).mtimeMs;}catch{return 0;}};
 const files=fs.readdirSync(config.publicationsDirectory,{withFileTypes:true}).filter(x=>x.isFile()&&/^code-publication-[a-f0-9-]{36}\.json$/i.test(x.name)).sort((a,b)=>getLast(a.name)-getLast(b.name)||a.name.localeCompare(b.name));
 for(const item of files){
  const id=item.name.slice(17,-5);if(!uuid(id))continue;
  const file=path.join(config.testsDirectory,'code-test-'+id+'.json');
  if(fs.existsSync(file)&&Date.now()-fs.lstatSync(file).mtimeMs<5*60*1000)continue;
  const draft=record<CodeDraftResult>(path.join(config.publicationsDirectory,item.name),8192,true);if(draft.state!=='draft-published')continue;
  try{
   const job=record<ExecutionJobSpec>(path.join(config.jobsDirectory,'job-'+id+'.json'),96*1024),candidate=record<CodeCandidateEvidence>(path.join(config.evidenceDirectory,'candidate-'+id+'.json'),160*1024,true),candidateStatus=record<CodeCandidateResult>(path.join(config.resultsDirectory,'code-result-'+id+'.json'),8192,true);
   const projects=config.projects.filter(p=>p.name===job.project&&p.repository===job.repository&&p.draftPublicationEnabled===true);
   if(job.id!==id||projects.length!==1)throw new Error('Unapproved project');
   const project=projects[0],token=credential(project);
   const result=await verifyCodeDraftTests({job,project,candidate,candidateStatus,draft,policies:config.testPolicies,read:suffix=>github(project.repository,token,'GET',suffix)});
   write(file,result);
  }catch{write(file,out(id,'blocked','Protected test evidence unavailable. No merge.'));}
  return 1;
 }
 return 0;
}
