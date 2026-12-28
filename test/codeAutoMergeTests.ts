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

import {mergeReviewedCode,CodeMergeProject} from '../src/orchestrator/review/codeAutoMerge';
import {CodeTestResult} from '../src/orchestrator/review/codeCiVerifier';
const mergeProject:CodeMergeProject={...project,automaticCodeMergeEnabled:true};
const test:CodeTestResult={schemaVersion:1,id,state:'tests-verified',checkedAt:new Date().toISOString(),message:'exact checks',headSha:head,baseSha:job.revision,testSessionId:'github-actions-15-1-16',runId:15,jobId:16,checkRunId:16,testName:policy.testStepName,startedAt:31,finishedAt:40};
function mergeFixture(opts:{unprotected?:boolean;pending?:boolean;wrongFiles?:boolean;changesRequested?:boolean;staleAfterReady?:boolean;wrongReady?:boolean;testWaiting?:boolean;rejected?:boolean}={}){
 let ready=false,merged=false,marks=0,merges=0;
 const readCounts:Record<string,number>={};
 const req=async(r:string,method:'GET'|'PUT',s:string,body?:any)=>{
  assert.strictEqual(r,repo);
  if(method==='PUT'){assert.strictEqual(s,'/pulls/8/merge');assert.deepStrictEqual(body,{sha:head,merge_method:'squash'});assert.ok(ready);merges++;if(opts.rejected)return{merged:false};merged=true;return{merged:true,sha:h('8')};}
  readCounts[s]=(readCounts[s]||0)+1;
  if(s==='')return{id:123,private:true,full_name:repo,default_branch:'main',archived:false,allow_squash_merge:true};
  if(s==='/commits/main')return{sha:job.revision,commit:{tree:{sha:root}}};
  if(s==='/branches/main/protection/required_status_checks'){if(opts.unprotected)throw new GitHubError(403);return{strict:true,contexts:[policy.jobName]};}
  if(s==='/pulls/8')return{number:8,node_id:'PR_node_id',draft:!ready,state:merged?'closed':'open',merged,merge_commit_sha:merged?h('8'):null,mergeable:true,mergeable_state:ready?'clean':'draft',changed_files:opts.wrongFiles?2:1,head:{ref:branch,sha:head,repo:{full_name:repo}},base:{ref:'main',sha:job.revision,repo:{full_name:repo}}};
  if(s==='/branches/main')return{commit:{sha:opts.staleAfterReady&&ready?h('9'):job.revision}};
  if(s==='/pulls/8/files?per_page=100&page=1')return[{filename:candidate.path,status:'modified'},...(opts.wrongFiles?[{filename:'other.gd',status:'modified'}]:[])];
  if(s==='/commits/'+head+'/check-runs?filter=latest&per_page=100&page=1')return{total_count:1,check_runs:[{id:16,name:policy.jobName,head_sha:head,status:opts.pending?'in_progress':'completed',conclusion:opts.pending?null:'success'}]};
  if(s==='/commits/'+head+'/status?per_page=100')return{sha:head,total_count:0,statuses:[]};
  if(s==='/pulls/8/reviews?per_page=100&page=1')return opts.changesRequested?[{user:{login:'reviewer'},state:'CHANGES_REQUESTED',commit_id:head}]:[];
  throw Error('Unexpected '+s);
 };
 const markReady=async(node:string)=>{assert.strictEqual(node,'PR_node_id');marks++;ready=true;return{id:node,number:8,isDraft:false,headRefOid:opts.wrongReady?h('9'):head,baseRefOid:job.revision,repository:{nameWithOwner:repo}};};
 const verifyTests:typeof verifyCodeDraftTests=async()=>opts.testWaiting?{...test,state:'awaiting-tests'}:test;
 return{request:req,markReady,verifyTests,counts:()=>({marks,merges})};
}
async function run(){
 let f=mergeFixture();let r=await mergeReviewedCode({job,project:mergeProject,candidate,candidateStatus,draft,test,policies:[policy],...f});
 assert.strictEqual(r.state,'merged');assert.strictEqual(r.mergeSha,h('8'));assert.deepStrictEqual(f.counts(),{marks:1,merges:1});
 for(const opts of [{unprotected:true},{pending:true},{wrongFiles:true},{changesRequested:true},{testWaiting:true}]){
  f=mergeFixture(opts);r=await mergeReviewedCode({job,project:mergeProject,candidate,candidateStatus,draft,test,policies:[policy],...f});assert.notStrictEqual(r.state,'merged',JSON.stringify(opts));assert.deepStrictEqual(f.counts(),{marks:0,merges:0});
 }
 for(const opts of [{staleAfterReady:true},{wrongReady:true}]){
  f=mergeFixture(opts);r=await mergeReviewedCode({job,project:mergeProject,candidate,candidateStatus,draft,test,policies:[policy],...f});assert.notStrictEqual(r.state,'merged');assert.strictEqual(f.counts().merges,0);
 }
 f=mergeFixture({unprotected:true});r=await mergeReviewedCode({job,project:{...mergeProject,allowOptimisticBaseMerge:true},candidate,candidateStatus,draft,test,policies:[policy],...f});assert.strictEqual(r.state,'merged');
 f=mergeFixture({rejected:true});r=await mergeReviewedCode({job,project:mergeProject,candidate,candidateStatus,draft,test,policies:[policy],...f});assert.strictEqual(r.state,'waiting');assert.strictEqual(f.counts().merges,1);
 console.log('Code auto-merge: simulated ready transition and conditional SHA merge, strict protection default, stale/scope/check/reviewer failure gates, no real GitHub writes.');
}
run().catch(e=>{console.error(e);process.exit(1)});
