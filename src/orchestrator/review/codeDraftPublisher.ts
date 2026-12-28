import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { ExecutionJobSpec } from '../dashboard/jobIntake';
import { credential, github, GitHubError } from '../dashboard/ticketPublisher';
import { applySingleFilePatch, CodeCandidateEvidence, CodeCandidateResult, CodeProject, CodeCandidateConfig, eligibleSourcePath, jobValid, liveBase, verifiedText } from './codeCandidateWorker';

const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const blob=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
type GitRequest=(method:'GET'|'POST',suffix:string,body?:unknown)=>Promise<any>;
type State='draft-published'|'deferred'|'blocked';
export interface CodeDraftResult {schemaVersion:1;id:string;state:State;message:string;checkedAt:string;headSha?:string;baseSha?:string;url?:string;implementationSessionId?:string;reviewSessionId?:string;}
export interface WorkflowProof {path:string;sha:string;}
export interface CodeDraftProject extends CodeProject {draftPublicationEnabled:boolean;workflowProof:WorkflowProof[];}
export interface CodeDraftConfig extends CodeCandidateConfig {publishDraftsEnabled:boolean;publicationsDirectory:string;projects:CodeDraftProject[];}
const out=(id:string,state:State,message:string,extra:Partial<CodeDraftResult>={}):CodeDraftResult=>({schemaVersion:1,id,state,message,checkedAt:new Date().toISOString(),...extra});
export function verifyCandidate(job:ExecutionJobSpec,project:CodeProject,candidate:CodeCandidateEvidence,status:CodeCandidateResult){
 if(!jobValid(job)||project.codeCandidatesEnabled!==true||project.writeEnabled!==true||project.repository!==job.repository||project.name!==job.project||!Number.isSafeInteger(project.repositoryId)||status.schemaVersion!==1||status.id!==job.id||status.state!=='candidate-ready'||candidate.schemaVersion!==1||candidate.id!==job.id||candidate.repository!==job.repository||candidate.revision!==job.revision||candidate.ticketBlobSha!==job.blobSha||candidate.path!==eligibleSourcePath(job)||candidate.implementationSessionId!==status.implementationSessionId||candidate.reviewSessionId!==status.reviewSessionId||candidate.reviewSessionId===candidate.implementationSessionId||candidate.reviewSessionId===job.assignment.reviewSessionId||candidate.implementationSessionId===job.assignment.reviewSessionId||!candidate.implementationSessionId||!candidate.reviewSessionId||!sha(candidate.originalBlobSha)||!sha(candidate.candidateBlobSha)||blob(candidate.before)!==candidate.originalBlobSha||blob(candidate.after)!==candidate.candidateBlobSha||candidate.originalBlobSha===candidate.candidateBlobSha||!Number.isFinite(candidate.implementationStartedAt)||!Number.isFinite(candidate.implementationFinishedAt)||candidate.implementationFinishedAt<candidate.implementationStartedAt||!candidate.review||candidate.review.sessionId!==candidate.reviewSessionId||candidate.review.approved!==true||!Number.isFinite(candidate.review.startedAt)||!Number.isFinite(candidate.review.finishedAt)||candidate.review.startedAt<candidate.implementationFinishedAt||candidate.review.finishedAt<candidate.review.startedAt||!Array.isArray(candidate.review.criteria)||!candidate.review.criteria.length||candidate.review.criteria.some(c=>c.passed!==true)||!Array.isArray(candidate.review.blockingFindings)||candidate.review.blockingFindings.length)throw new Error('Candidate receipt not verified');
 const patch=applySingleFilePatch(candidate.diff,candidate.path,candidate.before);
 if(patch.after!==candidate.after||patch.diff!==candidate.diff)throw new Error('Candidate source and exact patch disagree');
}
function validPr(pr:any,job:ExecutionJobSpec,branch:string,head:string){
 return pr?.draft===true&&pr.state==='open'&&pr.merged!==true&&Number.isSafeInteger(pr.number)&&pr.number>0&&pr.html_url==='https://github.com/'+job.repository+'/pull/'+pr.number&&pr.head?.ref===branch&&pr.head?.sha===head&&pr.head?.repo?.full_name===job.repository&&pr.base?.ref===job.baseBranch&&pr.base?.sha===job.revision&&pr.base?.repo?.full_name===job.repository;
}
async function exactCompare(q:GitRequest,job:ExecutionJobSpec,head:string,candidate:CodeCandidateEvidence){
 const c=await q('GET','/compare/'+job.revision+'...'+head);
 if(c.status!=='ahead'||c.ahead_by!==1||c.behind_by!==0||c.total_commits!==1||c.base_commit?.sha!==job.revision||c.merge_base_commit?.sha!==job.revision||!Array.isArray(c.commits)||c.commits.length!==1||c.commits[0]?.sha!==head||!Array.isArray(c.commits[0].parents)||c.commits[0].parents.length!==1||c.commits[0].parents[0]?.sha!==job.revision||!Array.isArray(c.files)||c.files.length!==1||c.files[0]?.filename!==candidate.path||c.files[0]?.status!=='modified'||c.files[0]?.sha!==candidate.candidateBlobSha)throw new Error('Candidate branch comparison does not match exactly one modified file');
}
async function checkOverlap(q:GitRequest,job:ExecutionJobSpec,filename:string,branch:string){
 const prs=await q('GET','/pulls?state=open&per_page=100');
 if(!Array.isArray(prs)||prs.length>25)throw new Error('PR inventory too large to safely verify');
 for(const pr of prs){
  if(pr.head?.ref===branch&&pr.head?.repo?.full_name===job.repository)continue;
  if(!Number.isSafeInteger(pr.number)||pr.number<1)throw new Error('Invalid PR inventory');
  const files=await q('GET','/pulls/'+pr.number+'/files?per_page=100');
  if(!Array.isArray(files)||files.length>=100||files.some(f=>!f||typeof f.filename!=='string'))throw new Error('PR file inventory incomplete');
  if(files.some(f=>f.filename===filename||f.previous_filename===filename))throw new Error('Another open PR modifies the selected source file');
 }
}
async function verifyWorkflowProof(q:GitRequest,root:string,proof:WorkflowProof[]){
 if(!Array.isArray(proof)||proof.length>30||proof.some(x=>!x||typeof x.path!=='string'||!/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/i.test(x.path)||!sha(x.sha))||new Set(proof.map(x=>x.path)).size!==proof.length)throw new Error('Configured workflow proof invalid');
 const readTree=async(s:string)=>{const t=await q('GET','/git/trees/'+s);if(t.sha!==s||t.truncated!==false||!Array.isArray(t.tree))throw new Error('Workflow tree inventory incomplete');return t.tree;};
 let rows=await readTree(root);
 let missing=false;
 for(const name of ['.github','workflows']){
  const matches=rows.filter((x:any)=>x.path===name);
  if(matches.length===0){missing=true;break;}
  if(matches.length!==1||matches[0].mode!=='040000'||matches[0].type!=='tree'||!sha(matches[0].sha))throw new Error('Workflow path is not a regular Git tree');
  rows=await readTree(matches[0].sha);
 }
 const current:WorkflowProof[]=missing?[]:rows.filter((x:any)=>typeof x.path==='string'&&/\.ya?ml$/i.test(x.path)).map((x:any)=>{
  if(x.mode!=='100644'||x.type!=='blob'||!sha(x.sha))throw new Error('Workflow file not a regular verified blob');
  return {path:'.github/workflows/'+x.path,sha:x.sha};
 });
 const order=(x:WorkflowProof[])=>JSON.stringify([...x].sort((a,b)=>a.path.localeCompare(b.path)));
 if(order(current)!==order(proof))throw new Error('Workflow inventory changed; audit triggers before draft publication');
}

/** Write only immutable Git objects, a fresh job-scoped branch and one DRAFT PR.
 * Never writes a default branch/ref, marks a draft ready, runs tests or merges. */
export async function publishReviewedCodeDraft(params:{job:ExecutionJobSpec;project:CodeDraftProject;candidate:CodeCandidateEvidence;status:CodeCandidateResult;request:GitRequest}):Promise<CodeDraftResult>{
 const {job,project,candidate,status,request:q}=params;
 try{
  verifyCandidate(job,project,candidate,status);
  if(project.draftPublicationEnabled!==true)return out(job.id,'deferred','Draft publication is disabled for this project until its workflow side effects are approved.');
  const meta={implementationSessionId:candidate.implementationSessionId,reviewSessionId:candidate.reviewSessionId,baseSha:job.revision};
  const tree=await liveBase(job,project,s=>q('GET',s));
  await verifyWorkflowProof(q,tree,project.workflowProof);
  const source=await verifiedText(s=>q('GET',s),tree,candidate.path,30*1024);
  const ticket=await verifiedText(s=>q('GET',s),tree,job.ticketPath,30*1024);
  if(source.sha!==candidate.originalBlobSha||source.text!==candidate.before||ticket.sha!==job.blobSha||ticket.text!==job.sourceMarkdown)throw new Error('Live source or ticket changed since review');
  const owner=job.repository.split('/')[0],branch='factory/code-'+job.id.toLowerCase(),refSuffix='/git/ref/heads/'+encodeURIComponent(branch);
  let ref:any;try{ref=await q('GET',refSuffix);}catch(e){if(!(e instanceof GitHubError)||e.status!==404)throw e;}
  let head:string;
  if(ref){if(ref.ref!=='refs/heads/'+branch||ref.object?.type!=='commit'||!sha(ref.object?.sha))throw new Error('Existing candidate ref invalid');head=ref.object.sha;}
  else {
   await checkOverlap(q,job,candidate.path,branch);
   const b=await q('POST','/git/blobs',{content:Buffer.from(candidate.after).toString('base64'),encoding:'base64'});
   if(b.sha!==candidate.candidateBlobSha)throw new Error('GitHub blob hash mismatch');
   const newTree=await q('POST','/git/trees',{base_tree:tree,tree:[{path:candidate.path,mode:'100644',type:'blob',sha:b.sha}]});
   if(!sha(newTree.sha)||newTree.sha===tree)throw new Error('GitHub tree identity missing');
   const updated=await verifiedText(s=>q('GET',s),newTree.sha,candidate.path,30*1024);
   if(updated.sha!==candidate.candidateBlobSha||updated.text!==candidate.after)throw new Error('GitHub tree does not contain reviewed patch');
   const commit=await q('POST','/git/commits',{message:'Factory reviewed code candidate '+job.id,tree:newTree.sha,parents:[job.revision]});
   if(!sha(commit.sha)||commit.tree?.sha!==newTree.sha||!Array.isArray(commit.parents)||commit.parents.length!==1||commit.parents[0]?.sha!==job.revision)throw new Error('GitHub candidate commit identity mismatch');
   head=commit.sha;
   await liveBase(job,project,s=>q('GET',s));
   const created=await q('POST','/git/refs',{ref:'refs/heads/'+branch,sha:head});
   if(created.ref!=='refs/heads/'+branch||created.object?.sha!==head||created.object?.type!=='commit')throw new Error('Candidate branch creation not verified');
  }
  const committed=await q('GET','/git/commits/'+head);
  if(committed.sha!==head||!sha(committed.tree?.sha)||!Array.isArray(committed.parents)||committed.parents.length!==1||committed.parents[0]?.sha!==job.revision)throw new Error('Candidate commit identity invalid');
  const headSource=await verifiedText(s=>q('GET',s),committed.tree.sha,candidate.path,30*1024);
  if(headSource.sha!==candidate.candidateBlobSha||headSource.text!==candidate.after)throw new Error('Candidate commit mode or exact blob mismatches independent review');

  await exactCompare(q,job,head,candidate);
  const found=await q('GET','/pulls?state=all&head='+encodeURIComponent(owner+':'+branch)+'&per_page=100');
  if(!Array.isArray(found)||found.length>1)throw new Error('Candidate PR identity ambiguous');
  if(found.length===1){const pr=await q('GET','/pulls/'+found[0].number);if(!validPr(pr,job,branch,head))throw new Error('Existing PR does not match reviewed draft');return out(job.id,'draft-published','Existing reviewed draft PR verified; tests and merge remain pending.',{...meta,headSha:head,url:pr.html_url});}
  await checkOverlap(q,job,candidate.path,branch);
  await liveBase(job,project,s=>q('GET',s));
  const freshRef=await q('GET',refSuffix);
  if(freshRef.ref!=='refs/heads/'+branch||freshRef.object?.sha!==head||freshRef.object?.type!=='commit')throw new Error('Candidate branch changed before publication');
  const pr=await q('POST','/pulls',{title:'Factory reviewed candidate: '+String(job.ticketId).replace(/[^A-Za-z0-9_.-]/g,'').slice(0,70),head:branch,base:job.baseBranch,draft:true,body:'One exact source file change from an owner-assigned Factory ticket. The implementation and a distinct independent review session approved the candidate. **Tests have not yet been verified. This is a draft PR, not approved for merge.**'});
  if(!validPr(pr,job,branch,head))throw new Error('GitHub draft PR response did not verify exact identity');
  return out(job.id,'draft-published','Reviewed draft PR created; independent tests and merge remain pending.',{...meta,headSha:head,url:pr.html_url});
 }catch(e){return out(uuid(job?.id)?job.id:'invalid','blocked',e instanceof GitHubError?'GitHub API status '+e.status+'; no merge attempted.':'Draft scope, current revision, overlap or GitHub identity could not be verified; no merge attempted.');}
}
function dir(p:string,rootOnly=false){const s=fs.lstatSync(p);if(!path.isAbsolute(p)||!s.isDirectory()||(process.platform==='linux'&&((s.mode&0o022)!==0||(rootOnly&&s.uid!==0))))throw new Error('Invalid protected directory');}
function record<T>(p:string,limit:number,rootOnly=false):T{const s=fs.lstatSync(p);if(!s.isFile()||s.size>limit||(process.platform==='linux'&&((s.mode&0o022)!==0||(rootOnly&&s.uid!==0))))throw new Error('Invalid coordinator record');return JSON.parse(fs.readFileSync(p,'utf8')) as T;}
function write(p:string,value:CodeDraftResult){const t=p+'.'+randomUUID()+'.tmp';fs.writeFileSync(t,JSON.stringify(value),{mode:0o640,flag:'wx'});fs.renameSync(t,p);}
export async function processCodeDraftQueue(config:CodeDraftConfig):Promise<number>{
 if(process.platform!=='linux'||process.getuid?.()!==0||config.schemaVersion!==1||config.enabled!==true||config.publishDraftsEnabled!==true||!Array.isArray(config.projects)||config.projects.length>50)throw new Error('Draft publisher not enabled');
 const dirs=[config.jobsDirectory,config.resultsDirectory,config.evidenceDirectory,config.publicationsDirectory];
 if(new Set(dirs.map(p=>path.resolve(p))).size!==4)throw new Error('Distinct private directories required');
 dir(config.jobsDirectory);dir(config.resultsDirectory,true);dir(config.evidenceDirectory,true);dir(config.publicationsDirectory,true);
 if((fs.lstatSync(config.evidenceDirectory).mode&0o077)!==0)throw new Error('Evidence directory not root-only');
 for(const item of fs.readdirSync(config.resultsDirectory,{withFileTypes:true}).filter(x=>x.isFile()&&/^code-result-[a-f0-9-]{36}\.json$/i.test(x.name)).sort((a,b)=>a.name.localeCompare(b.name))){
  const id=item.name.slice(12,-5);if(!uuid(id))continue;
  const file=path.join(config.publicationsDirectory,'code-publication-'+id+'.json');if(fs.existsSync(file))continue;
  const status=record<CodeCandidateResult>(path.join(config.resultsDirectory,item.name),8192,true);if(status.state!=='candidate-ready')continue;
  try{
   const job=record<ExecutionJobSpec>(path.join(config.jobsDirectory,'job-'+id+'.json'),96*1024),candidate=record<CodeCandidateEvidence>(path.join(config.evidenceDirectory,'candidate-'+id+'.json'),160*1024,true);
   const projects=config.projects.filter(p=>p.name===job.project&&p.repository===job.repository&&p.codeCandidatesEnabled===true);
   if(job.id!==id||projects.length!==1)throw new Error('Unapproved project');
   const project=projects[0],token=credential(project);
   const result=await publishReviewedCodeDraft({job,project,candidate,status,request:(method,suffix,body)=>github(project.repository,token,method,suffix,body)});
   write(file,result);
  }catch{write(file,out(id,'blocked','Protected candidate receipt or draft publication unavailable; no merge attempted.'));}
  return 1;
 }
 return 0;
}
