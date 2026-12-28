import * as fs from 'fs';
import * as path from 'path';
import {randomUUID} from 'crypto';
import type {ExecutionJobSpec} from '../dashboard/jobIntake';
import {credential,github,GitHubError} from '../dashboard/ticketPublisher';
import {CodeCandidateEvidence,CodeCandidateResult,liveBase} from './codeCandidateWorker';
import {CodeDraftProject,CodeDraftResult,verifyCandidate} from './codeDraftPublisher';
import {CodeTestConfig,CodeTestPolicy,CodeTestResult,verifyCodeDraftTests} from './codeCiVerifier';
import {GitHubMergeRequest,readGitHubMergeCandidate} from './githubMergeAdapter';
import {MergeEvidence,SessionReceipt,ProjectMergePolicy,mergeVerifiedPullRequest,MergeCandidate,evaluateMergeGate} from './mergeGate';

export interface CodeMergeProject extends CodeDraftProject {automaticCodeMergeEnabled:boolean;allowOptimisticBaseMerge?:boolean;}
export interface CodeMergeConfig extends CodeTestConfig {mergeCodeEnabled:boolean;mergesDirectory:string;projects:CodeMergeProject[];}
export interface CodeMergeResult {schemaVersion:1;id:string;state:'waiting'|'blocked'|'merged';message:string;checkedAt:string;headSha?:string;baseSha?:string;mergeSha?:string;url?:string;}
type ReadyRequest=(nodeId:string)=>Promise<any>;
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const n=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const out=(id:string,state:CodeMergeResult['state'],message:string,extra:Partial<CodeMergeResult>={}):CodeMergeResult=>({schemaVersion:1,id,state,message,checkedAt:new Date().toISOString(),...extra});
function exactScope(c:MergeCandidate,job:ExecutionJobSpec,candidate:CodeCandidateEvidence,draft:CodeDraftResult,number:number){
 return c.repository===job.repository&&c.number===number&&c.headSha===draft.headSha&&c.baseSha===job.revision&&c.baseRef===job.baseBranch&&c.headRef==='factory/code-'+job.id.toLowerCase()&&c.filesComplete&&c.changedFiles.length===1&&c.changedFiles[0]===candidate.path;
}
function receiptMatches(t:CodeTestResult,draft:CodeDraftResult,job:ExecutionJobSpec){
 return t.schemaVersion===1&&t.id===job.id&&t.state==='tests-verified'&&t.headSha===draft.headSha&&t.baseSha===job.revision&&typeof t.testSessionId==='string'&&t.testSessionId.length>0&&n(t.runId)&&n(t.jobId)&&n(t.checkRunId)&&Number.isFinite(t.startedAt)&&Number.isFinite(t.finishedAt)&&t.finishedAt!>=t.startedAt!&&typeof t.testName==='string'&&t.testName.length>0;
}
/** Separate code merge lane, never a ticket metadata shortcut. Explicit project
 * allowlist, current workflow/test policy, real independent receipts and conditional head-SHA merge. */
export async function mergeReviewedCode(params:{job:ExecutionJobSpec;project:CodeMergeProject;candidate:CodeCandidateEvidence;candidateStatus:CodeCandidateResult;draft:CodeDraftResult;test:CodeTestResult;policies:CodeTestPolicy[];request:GitHubMergeRequest;markReady:ReadyRequest;verifyTests?:typeof verifyCodeDraftTests}):Promise<CodeMergeResult>{
 const {job,project,candidate,candidateStatus,draft,test,policies,request,markReady}=params;
 try{
  if(project.automaticCodeMergeEnabled!==true||project.draftPublicationEnabled!==true)return out(job.id,'blocked','Code auto-merge is not enabled for this audited project.');
  verifyCandidate(job,project,candidate,candidateStatus);
  if(!receiptMatches(test,draft,job)||!sha(draft.headSha)||draft.baseSha!==job.revision||typeof draft.url!=='string'||!draft.url.startsWith('https://github.com/'+job.repository+'/pull/')||!/^[1-9]\d*$/.test(draft.url.slice(('https://github.com/'+job.repository+'/pull/').length)))throw new Error('Exact test or draft receipt missing');
  const number=Number(draft.url.slice(('https://github.com/'+job.repository+'/pull/').length));if(!n(number))throw new Error('Invalid PR number');
  const read=(suffix:string)=>request(job.repository,'GET',suffix);
  const scope={headSha:draft.headSha,baseSha:job.revision,url:draft.url};
  const verified=await (params.verifyTests||verifyCodeDraftTests)({job,project,candidate,candidateStatus,draft,policies,read});
  if(!receiptMatches(verified,draft,job))return out(job.id,verified.state==='awaiting-tests'?'waiting':'blocked','Fresh real CI test evidence is not verified. No merge.',scope);
  if(verified.testSessionId!==test.testSessionId||verified.runId!==test.runId||verified.jobId!==test.jobId||verified.checkRunId!==test.checkRunId)return out(job.id,'waiting','CI was rerun; waiting for its newly verified receipt before merge.',scope);
  const matching=policies.filter(p=>p.repository===job.repository&&candidate.path.startsWith(p.sourcePrefix)&&candidate.path.endsWith(p.extension)&&p.testStepName===verified.testName);
  if(matching.length!==1)throw new Error('Ambiguous audited CI policy');
  if(project.allowOptimisticBaseMerge!==true){
   let protection:any;try{protection=await read('/branches/'+encodeURIComponent(job.baseBranch)+'/protection/required_status_checks');}catch{return out(job.id,'blocked','GitHub up-to-date branch protection is not available. No code merge.',scope);}
   if(protection?.strict!==true||!Array.isArray(protection.contexts)||!protection.contexts.includes(matching[0].jobName))return out(job.id,'blocked','Strict up-to-date required check protection is not verified. No code merge.',scope);
  }

  await liveBase(job,project,read);
  const repo=await read('');
  const method=repo.allow_squash_merge===true?'squash':repo.allow_merge_commit===true?'merge':repo.allow_rebase_merge===true?'rebase':undefined;if(!method)throw new Error('No supported GitHub merge method');
  const fresh=async()=>{const c=await readGitHubMergeCandidate(job.repository,number,request);if(!exactScope(c,job,candidate,draft,number))throw new Error('PR scope/head/base changed');return c;};
  const before=await fresh();
  if(!before.open||before.reviewDecision==='changes-requested'||before.checks.some(c=>c.state==='failure'))return out(job.id,'blocked','PR is closed, has changes requested, or a failing check.',scope);
  if(!before.checksComplete||before.checks.some(c=>c.state==='pending')||!before.checks.some(c=>c.name===matching[0].jobName&&c.headSha===draft.headSha&&c.state==='success'))return out(job.id,'waiting','Waiting for all exact GitHub checks to finish.',scope);
  const headSha=draft.headSha,baseSha=job.revision;
  const impl:SessionReceipt={sessionId:candidate.implementationSessionId,role:'implementation',repository:job.repository,headSha,baseSha,state:'succeeded',startedAt:candidate.implementationStartedAt,finishedAt:candidate.implementationFinishedAt};
  const review:SessionReceipt={sessionId:candidate.reviewSessionId,role:'review',repository:job.repository,headSha,baseSha,state:'succeeded',startedAt:candidate.review.startedAt,finishedAt:candidate.review.finishedAt};
  const verification:SessionReceipt={sessionId:verified.testSessionId!,role:'verification',repository:job.repository,headSha,baseSha,state:'succeeded',startedAt:verified.startedAt!,finishedAt:verified.finishedAt!};
  const receipts=[impl,review,verification];if(new Set(receipts.map(r=>r.sessionId)).size!==3||verification.startedAt<impl.finishedAt)throw new Error('Independent verification session not distinct');
  const lookup=(sessionId:string)=>receipts.find(r=>r.sessionId===sessionId);
  const evidence:MergeEvidence={implementationSessionId:impl.sessionId,validationKind:'technical',review:{sessionId:review.sessionId,headSha,baseSha,approved:true,criteria:candidate.review.criteria,blockingFindings:[],validationKind:'technical'},tests:{sessionId:verification.sessionId,headSha,baseSha,commands:[{command:'Verified GitHub Actions step: '+matching[0].testStepName,exitCode:0}]}};
  const policy:ProjectMergePolicy={repository:job.repository,enabled:true,allowedBase:job.baseBranch,requiredCheckNames:[matching[0].jobName],allowTestOnly:false};
  const preflight=evaluateMergeGate({...before,draft:false,mergeableState:before.draft&&before.mergeableState==='draft'?'clean':before.mergeableState},evidence,policy,lookup);
  if(!preflight.allowed)return out(job.id,'waiting','The complete independent merge gate does not pass yet.',scope);

  if(before.draft){
   if(before.mergeable!==true||!['draft','clean'].includes(before.mergeableState))return out(job.id,'waiting','GitHub has not reported the draft safely mergeable.',scope);
   const pr=await read('/pulls/'+number);
   if(pr.number!==number||pr.draft!==true||pr.state!=='open'||pr.head?.sha!==headSha||pr.base?.sha!==baseSha||pr.head?.repo?.full_name!==job.repository||pr.base?.repo?.full_name!==job.repository||typeof pr.node_id!=='string'||pr.node_id.length<1||pr.node_id.length>200)throw new Error('Ready transition PR identity mismatch');
   const ready=await markReady(pr.node_id);
   if(ready.id!==pr.node_id||ready.number!==number||ready.isDraft!==false||ready.headRefOid!==headSha||ready.baseRefOid!==baseSha||ready.repository?.nameWithOwner!==job.repository)throw new Error('GitHub ready transition not verified');
  }
  const merged=await mergeVerifiedPullRequest({policy,evidence,lookup,readFresh:fresh,mergeExact:async(repo,pr,head)=>{
   if(repo!==job.repository||pr!==number||head!==headSha)throw new Error('Merge identity changed');
   const result=await request(repo,'PUT','/pulls/'+pr+'/merge',{sha:head,merge_method:method});
   return {merged:result.merged===true,sha:typeof result.sha==='string'?result.sha:undefined};
  }});
  if(merged.merged&&sha(merged.sha)){const observed=await read('/pulls/'+number);if(observed.merged===true&&observed.merge_commit_sha===merged.sha&&observed.head?.sha===headSha&&observed.head?.repo?.full_name===job.repository&&observed.base?.repo?.full_name===job.repository)return out(job.id,'merged','Exact implementation, independent review, real CI test and all fresh GitHub gates passed; merge verified.',{...scope,mergeSha:merged.sha});return out(job.id,'waiting','GitHub returned a merge response but final PR state is not verified. Do not retry blindly.',scope);}
  return out(job.id,'waiting','GitHub did not accept a conditional clean merge yet. No unsafe fallback.',scope);
 }catch(e){if(e instanceof GitHubError&&e.status===403)return out(uuid(job?.id)?job.id:'invalid','waiting','GitHub Checks or merge permission unavailable; no merge attempted.');return out(uuid(job?.id)?job.id:'invalid','blocked','Code merge scope or evidence could not be verified; no merge attempted.');}
}
/** Official markPullRequestReadyForReview mutation, only invoked after exact scoped verification. */
export async function markGitHubDraftReady(token:string,nodeId:string):Promise<any>{
 const query='mutation Ready($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id number isDraft headRefOid baseRefOid repository{nameWithOwner}}}}';
 const r=await fetch('https://api.github.com/graphql',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','User-Agent':'agentic-kanban-factory'},body:JSON.stringify({query,variables:{id:nodeId}}),redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw new GitHubError(r.status);
 const body=await r.json();if(body.errors?.length||!body.data?.markPullRequestReadyForReview?.pullRequest)throw new Error('GitHub ready mutation rejected');return body.data.markPullRequestReadyForReview.pullRequest;
}
function dir(p:string){const s=fs.lstatSync(p);if(!path.isAbsolute(p)||!s.isDirectory()||(s.mode&0o022)!==0)throw new Error('Invalid coordinator directory');}
function record<T>(p:string,limit:number,rootOnly=false):T{const s=fs.lstatSync(p);if(!s.isFile()||s.size>limit||(s.mode&0o022)!==0||(rootOnly&&s.uid!==0))throw new Error('Invalid coordinator file');return JSON.parse(fs.readFileSync(p,'utf8')) as T;}
function write(p:string,value:CodeMergeResult){const t=p+'.'+randomUUID()+'.tmp';fs.writeFileSync(t,JSON.stringify(value),{mode:0o640,flag:'wx'});fs.renameSync(t,p);}
export async function processCodeMergeQueue(config:CodeMergeConfig):Promise<number>{
 if(process.platform!=='linux'||process.getuid?.()!==0||config.schemaVersion!==1||config.mergeCodeEnabled!==true||!Array.isArray(config.projects)||!Array.isArray(config.testPolicies))throw new Error('Code merge worker not enabled');
 const dirs=[config.jobsDirectory,config.resultsDirectory,config.evidenceDirectory,config.publicationsDirectory,config.testsDirectory,config.mergesDirectory];if(new Set(dirs.map(p=>path.resolve(p))).size!==6)throw new Error('Distinct coordinator directories required');
 dirs.forEach(dir);if(fs.lstatSync(config.evidenceDirectory).uid!==0||(fs.lstatSync(config.evidenceDirectory).mode&0o077)!==0||fs.lstatSync(config.mergesDirectory).uid!==0)throw new Error('Protected root-owned merge evidence required');
 for(const item of fs.readdirSync(config.testsDirectory,{withFileTypes:true}).filter(x=>x.isFile()&&/^code-test-[a-f0-9-]{36}\.json$/i.test(x.name)).sort((a,b)=>a.name.localeCompare(b.name))){
  const id=item.name.slice(10,-5);if(!uuid(id))continue;
  const file=path.join(config.mergesDirectory,'code-merge-'+id+'.json');
  if(fs.existsSync(file)){const old=record<CodeMergeResult>(file,8192,true);if(old.state==='merged'||old.state==='blocked'||Date.now()-fs.lstatSync(file).mtimeMs<2*60*1000)continue;}
  const test=record<CodeTestResult>(path.join(config.testsDirectory,item.name),8192,true);if(test.state!=='tests-verified')continue;
  try{
   const job=record<ExecutionJobSpec>(path.join(config.jobsDirectory,'job-'+id+'.json'),96*1024),candidate=record<CodeCandidateEvidence>(path.join(config.evidenceDirectory,'candidate-'+id+'.json'),160*1024,true),candidateStatus=record<CodeCandidateResult>(path.join(config.resultsDirectory,'code-result-'+id+'.json'),8192,true),draft=record<CodeDraftResult>(path.join(config.publicationsDirectory,'code-publication-'+id+'.json'),8192,true);
   const projects=config.projects.filter(p=>p.name===job.project&&p.repository===job.repository&&p.automaticCodeMergeEnabled===true);
   if(job.id!==id||projects.length!==1)throw new Error('Unapproved code merge project');
   const project=projects[0],token=credential(project);
   const merged=await mergeReviewedCode({job,project,candidate,candidateStatus,draft,test,policies:config.testPolicies,request:(repo,method,suffix,body)=>{if(repo!==project.repository)throw new Error('Unapproved repository');return github(repo,token,method,suffix,body);},markReady:nodeId=>markGitHubDraftReady(token,nodeId)});
   write(file,merged);
  }catch{write(file,out(id,'blocked','Protected merge evidence or project authorization unavailable. No merge.'));}
  return 1;
 }
 return 0;
}
