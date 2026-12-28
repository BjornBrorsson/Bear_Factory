import * as assert from 'assert';
import {createHash} from 'crypto';
import {verifyCodeDraftTests,CodeTestPolicy} from '../src/orchestrator/review/codeCiVerifier';
import {CodeDraftProject,CodeDraftResult} from '../src/orchestrator/review/codeDraftPublisher';
import {CodeCandidateEvidence,CodeCandidateResult} from '../src/orchestrator/review/codeCandidateWorker';
import {ExecutionJobSpec} from '../src/orchestrator/dashboard/jobIntake';
import {GitHubError} from '../src/orchestrator/dashboard/ticketPublisher';
const b=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex'),h=(s:string)=>s.repeat(40);
const repo='example/private',id='11111111-2222-4333-8444-555555555555',head=h('3'),branch='factory/code-'+id,root=h('e'),newRoot=h('2'),gh=h('5'),workflows=h('6'),godot=h('7');
const filename='godot/math.gd',before='func add(a, b):\n    return a - b\n',after='func add(a, b):\n    return a + b\n',diff='--- a/'+filename+'\n+++ b/'+filename+'\n@@ -1,2 +1,2 @@\n func add(a, b):\n-    return a - b\n+    return a + b\n';
const ticket='# 001 - Fix add\n\n| Field | Value |\n|---|---|\n| Status | Ready |\n| Assignee | devin-cli |\n\n## Summary\nFix addition in \x60godot/math.gd\x60.\n\n## Acceptance Criteria\n- [ ] add(2, 3) returns 5\n';
const wf='name: Tests\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Run test suite\n        run: test-command\n';
const policy:CodeTestPolicy={repository:repo,sourcePrefix:'godot/',extension:'.gd',workflowId:12,workflowPath:'.github/workflows/test.yml',workflowBlobSha:b(wf),jobName:'Test job',testStepName:'Run test suite'};
const project:CodeDraftProject={name:'Example',repository:repo,repositoryId:123,credentialFile:'/not-used',ticketRoot:'Tickets',writeEnabled:true,codeCandidatesEnabled:true,draftPublicationEnabled:true,workflowProof:[{path:policy.workflowPath,sha:policy.workflowBlobSha}]};
const job:ExecutionJobSpec={schemaVersion:1,id,actionId:id,state:'queued',project:'Example',repository:repo,ticketPath:'Tickets/001.md',ticketId:'001',title:'Fix add',revision:h('a'),blobSha:b(ticket),baseBranch:'main',provider:'devin-cli',model:'swe-2-1-medium',requiresLiveFreeEntitlement:true,objective:'Fix add\n\nFix addition in \x60godot/math.gd\x60.',acceptanceCriteria:['add(2, 3) returns 5'],sourceMarkdown:ticket,createdAt:new Date().toISOString(),assignment:{publicationUrl:'https://github.com/'+repo+'/pull/7',baseSha:h('b'),headSha:h('c'),mergeSha:h('d'),reviewSessionId:'ticket-review'}};
const candidate:CodeCandidateEvidence={schemaVersion:1,id,repository:repo,revision:job.revision,ticketBlobSha:job.blobSha,path:filename,originalBlobSha:b(before),candidateBlobSha:b(after),diff,before,after,implementationSessionId:'impl',implementationStartedAt:10,implementationFinishedAt:20,reviewSessionId:'review',createdAt:new Date().toISOString(),review:{sessionId:'review',startedAt:21,finishedAt:30,approved:true,criteria:[{criterion:'logic',passed:true}],blockingFindings:[]}};
const candidateStatus:CodeCandidateResult={schemaVersion:1,id,state:'candidate-ready',message:'candidate only',checkedAt:new Date().toISOString(),implementationSessionId:'impl',reviewSessionId:'review'};
const draft:CodeDraftResult={schemaVersion:1,id,state:'draft-published',message:'no tests',checkedAt:new Date().toISOString(),headSha:head,baseSha:job.revision,url:'https://github.com/'+repo+'/pull/8',implementationSessionId:'impl',reviewSessionId:'review'};
function fixture(opts:{stale?:boolean;skip?:boolean;fail?:boolean;otherRun?:boolean;wrongApp?:boolean;wrongHead?:boolean;forbidden?:boolean;workflowChanged?:boolean;noRun?:boolean;changedPr?:boolean}={}){
 const reads:string[]=[];let prs=0;
 const tree=(sha:string,entries:any[])=>({sha,truncated:false,tree:entries}),dir=(p:string,s:string)=>({path:p,mode:'040000',type:'tree',sha:s}),file=(p:string,t:string)=>({path:p,mode:'100644',type:'blob',sha:b(t),size:Buffer.byteLength(t)});
 const read=async(s:string)=>{
  reads.push(s);
  if(s==='')return{id:123,private:true,full_name:repo,default_branch:'main',archived:false};
  if(s==='/commits/main')return{sha:opts.stale?h('0'):job.revision,commit:{tree:{sha:root}}};
  if(s==='/git/commits/'+head)return{sha:head,tree:{sha:newRoot},parents:[{sha:job.revision}]};
  if(s==='/git/trees/'+root)return tree(root,[dir('.github',gh)]);
  if(s==='/git/trees/'+newRoot)return tree(newRoot,[dir('.github',gh),dir('godot',godot)]);
  if(s==='/git/trees/'+gh)return tree(gh,[dir('workflows',workflows)]);
  if(s==='/git/trees/'+workflows)return tree(workflows,[file('test.yml',opts.workflowChanged?wf+'# changed\n':wf)]);
  if(s==='/git/trees/'+godot)return tree(godot,[file('math.gd',after)]);
  for(const t of [wf,wf+'# changed\n',after])if(s==='/git/blobs/'+b(t))return{sha:b(t),encoding:'base64',content:Buffer.from(t).toString('base64')};
  if(s==='/pulls/8'){prs++;return{number:8,draft:true,state:'open',merged:false,html_url:draft.url,head:{ref:branch,sha:opts.changedPr&&prs>1?h('9'):head,repo:{full_name:repo}},base:{ref:'main',sha:job.revision,repo:{full_name:repo}}};}
  if(s==='/actions/workflows/12')return{id:12,path:policy.workflowPath,state:'active'};
  if(s==='/actions/workflows/12/runs?event=pull_request&head_sha='+head+'&per_page=100'){const rows=opts.noRun?[]:[{id:15,run_attempt:1,workflow_id:12,event:'pull_request',head_sha:opts.otherRun?h('9'):head,head_branch:branch,repository:{full_name:repo},head_repository:{full_name:repo},pull_requests:[{number:8,head:{sha:head},base:{sha:job.revision}}],created_at:'2026-01-01T10:00:00Z',status:'completed',conclusion:opts.fail?'failure':'success'}];return{total_count:rows.length,workflow_runs:rows};}
  if(s==='/actions/runs/15/attempts/1/jobs?per_page=100')return{total_count:1,jobs:[{id:16,name:policy.jobName,run_id:15,head_sha:head,status:'completed',conclusion:'success',steps:[{name:policy.testStepName,status:'completed',conclusion:opts.skip?'skipped':'success',started_at:'2026-01-01T10:01:00Z',completed_at:'2026-01-01T10:02:00Z'}],check_run_url:'https://api.github.com/repos/'+repo+'/check-runs/16'}]};
  if(s==='/check-runs/16'){if(opts.forbidden)throw new GitHubError(403);return{id:16,app:{slug:opts.wrongApp?'third-party':'github-actions'},head_sha:opts.wrongHead?h('9'):head,name:policy.jobName,status:'completed',conclusion:'success'};}
  throw Error('Unexpected GET '+s);
 };return {read,reads};
}
async function main(){
 let f=fixture();let r=await verifyCodeDraftTests({job,project,candidate,candidateStatus,draft,policies:[policy],...f});
 assert.strictEqual(r.state,'tests-verified');assert.strictEqual(r.headSha,head);assert.strictEqual(r.testSessionId,'github-actions-15-1-16');assert.strictEqual(r.testName,'Run test suite');
 for(const opts of [{stale:true},{skip:true},{fail:true},{wrongApp:true},{wrongHead:true},{workflowChanged:true},{changedPr:true}]){
  f=fixture(opts);r=await verifyCodeDraftTests({job,project,candidate,candidateStatus,draft,policies:[policy],...f});assert.strictEqual(r.state,'blocked',JSON.stringify(opts));assert.ok(!r.testSessionId);
 }
 for(const opts of [{otherRun:true},{noRun:true},{forbidden:true}]){
  f=fixture(opts);r=await verifyCodeDraftTests({job,project,candidate,candidateStatus,draft,policies:[policy],...f});assert.strictEqual(r.state,'awaiting-tests',JSON.stringify(opts));assert.ok(!r.testSessionId);
 }
 f=fixture();r=await verifyCodeDraftTests({job,project,candidate,candidateStatus,draft,policies:[],...f});assert.strictEqual(r.state,'no-policy');assert.strictEqual(f.reads.length,0);
 console.log('Code CI verification: actual pinned Actions test step/check identity, stale and skipped/failing/unrelated/missing tests rejected, missing scope waits, no writes.');
}
main().catch(e=>{console.error(e);process.exit(1)});
