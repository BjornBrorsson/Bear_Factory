import * as assert from 'assert';
import {createHash} from 'crypto';
import {eligibleSourcePath, prepareCodeCandidate, CodeProject, ValidateAndApply, applySingleFilePatch} from '../src/orchestrator/review/codeCandidateWorker';
import {ExecutionJobSpec} from '../src/orchestrator/dashboard/jobIntake';
import {TicketReviewResult} from '../src/orchestrator/review/ticketReviewWorker';

const blob=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
const h=(s:string)=>s.repeat(40);
const repo='example/private-project',branch='main',ticket='# 001 - Fix add\n\n| Field | Value |\n|---|---|\n| Status | Ready |\n| Assignee | devin-cli |\n\n## Summary\nFix addition in \x60src/math.ts\x60.\n\n## Acceptance Criteria\n- [ ] add(2, 3) returns 5\n',before='export function add(a:number,b:number){return a-b;}\n',after='export function add(a:number,b:number){return a+b;}\n';
const diff='--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1 +1 @@\n-'+before+'+'+after;
const id='11111111-2222-4333-8444-555555555555';
const project:CodeProject={name:'Example',repository:repo,repositoryId:123,credentialFile:'/not-used',ticketRoot:'Tickets',writeEnabled:true,codeCandidatesEnabled:true};
const job:ExecutionJobSpec={schemaVersion:1,id,actionId:id,state:'queued',project:'Example',repository:repo,ticketPath:'Tickets/001.md',ticketId:'001',title:'Fix add',revision:h('a'),blobSha:blob(ticket),baseBranch:branch,provider:'devin-cli',model:'swe-2-1-medium',requiresLiveFreeEntitlement:true,objective:'Fix add\n\nFix addition in \x60src/math.ts\x60.',acceptanceCriteria:['add(2, 3) returns 5'],sourceMarkdown:ticket,createdAt:new Date().toISOString(),assignment:{publicationUrl:'https://github.com/'+repo+'/pull/7',baseSha:h('b'),headSha:h('c'),mergeSha:h('d'),reviewSessionId:'ticket-review'}};
const assigned:TicketReviewResult={id,state:'merged',message:'ok',checkedAt:new Date().toISOString(),baseSha:h('b'),headSha:h('c'),mergeSha:h('d'),reviewSessionId:'ticket-review'};
function fixture(overrides:Record<string,any>={}){
 const reads:string[]=[];let calls=0,reviews=0,live=0;
 const trees:Record<string,any>={
 ['/git/trees/'+h('e')]:{sha:h('e'),truncated:false,tree:[{path:'Tickets',mode:'040000',type:'tree',sha:h('f')},{path:'src',mode:'040000',type:'tree',sha:h('1')}]},
 ['/git/trees/'+h('f')]:{sha:h('f'),truncated:false,tree:[{path:'001.md',mode:'100644',type:'blob',sha:blob(ticket),size:Buffer.byteLength(ticket)}]},
 ['/git/trees/'+h('1')]:{sha:h('1'),truncated:false,tree:[{path:'math.ts',mode:'100644',type:'blob',sha:blob(before),size:Buffer.byteLength(before)}]},
 };
 const read=async(s:string)=>{reads.push(s);if(Object.prototype.hasOwnProperty.call(overrides,s))return overrides[s];if(s==='')return {id:123,private:true,full_name:repo,default_branch:branch,archived:false};if(s==='/commits/main'){live++;return {sha:h('a'),commit:{tree:{sha:h('e')}}};}if(s==='/pulls/7')return {merged:true,merge_commit_sha:h('d'),head:{sha:h('c'),repo:{full_name:repo}},base:{ref:branch,repo:{full_name:repo}}};if(trees[s])return trees[s];for(const text of [ticket,before])if(s==='/git/blobs/'+blob(text))return {sha:blob(text),encoding:'base64',content:Buffer.from(text).toString('base64')};throw Error('Unexpected read');};
 const generate=async(prompt:string)=>{calls++;assert.ok(prompt.includes('src/math.ts'));assert.ok(!prompt.includes('/not-used'));return {sessionId:'implementation-unique',startedAt:10,finishedAt:20,diff};};
 const review=async(prompt:string)=>{reviews++;assert.ok(prompt.includes('Do not claim tests were run'));return {sessionId:'review-unique',startedAt:21,finishedAt:31,approved:true,criteria:[{criterion:'logic',passed:true}],blockingFindings:[]};};
 const apply:ValidateAndApply=(patch,filename,original)=>{assert.strictEqual(patch,diff);assert.strictEqual(filename,'src/math.ts');assert.strictEqual(original,before);return {diff:patch,after};};
 return {read,generate,review,apply,reads,counts:()=>({calls,reviews,live})};
}
async function main(){
 assert.strictEqual(eligibleSourcePath(job),'src/math.ts');
 assert.strictEqual(applySingleFilePatch(diff+'\n','src/math.ts',before).after,after);
 assert.throws(()=>applySingleFilePatch(diff,'src/other.ts',before));
 assert.throws(()=>eligibleSourcePath({...job,objective:'No explicit path'}));
 assert.throws(()=>eligibleSourcePath({...job,objective:'Change \x60src/math.ts\x60 and \x60src/other.ts\x60'}));
 assert.throws(()=>eligibleSourcePath({...job,objective:'Change \x60.github/workflows/deploy.js\x60'}));
 let f=fixture();let r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f});
 assert.strictEqual(r.result.state,'candidate-ready');assert.strictEqual(r.evidence?.candidateBlobSha,blob(after));assert.strictEqual(r.evidence?.revision,job.revision);assert.deepStrictEqual(f.counts(),{calls:1,reviews:1,live:2});
 assert.strictEqual(r.result.implementationSessionId,'implementation-unique');assert.strictEqual(r.result.reviewSessionId,'review-unique');
 f=fixture({'/commits/main':{sha:h('0'),commit:{tree:{sha:h('e')}}}});r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f});assert.strictEqual(r.result.state,'deferred');assert.strictEqual(f.counts().calls,0);
 f=fixture({'':{id:123,private:false,full_name:repo,default_branch:branch,archived:false}});r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f});assert.strictEqual(r.result.state,'deferred');assert.strictEqual(f.counts().calls,0);
 f=fixture({['/git/blobs/'+blob(ticket)]:{sha:blob(ticket),encoding:'base64',content:Buffer.from('tampered\n').toString('base64')}});r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f});assert.strictEqual(r.result.state,'deferred');assert.strictEqual(f.counts().calls,0);
 f=fixture();r=await prepareCodeCandidate({job,project,assignmentReview:{...assigned,reviewSessionId:'wrong'},...f});assert.strictEqual(r.result.state,'blocked');assert.strictEqual(f.counts().calls,0);
 f=fixture();r=await prepareCodeCandidate({job:{...job,objective:'Tampered objective in \x60src/math.ts\x60.'},project,assignmentReview:assigned,...f});assert.strictEqual(r.result.state,'deferred');assert.strictEqual(f.counts().calls,0);
 f=fixture();r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f,apply:()=>{throw Error('invalid')}});assert.strictEqual(r.result.state,'blocked');assert.strictEqual(f.counts().reviews,0);
 f=fixture();r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f,review:async()=>({sessionId:'implementation-unique',startedAt:21,finishedAt:30,approved:true,criteria:[{criterion:'x',passed:true}],blockingFindings:[]})});assert.strictEqual(r.result.state,'blocked');assert.ok(!r.evidence);
 f=fixture();r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f,review:async()=>({sessionId:'review-unique',startedAt:21,finishedAt:30,approved:false,criteria:[{criterion:'x',passed:false}],blockingFindings:['no']})});assert.strictEqual(r.result.state,'blocked');assert.ok(!r.evidence);
 f=fixture();let baseReads=0;const read=async(s:string)=>s==='/commits/main'&&++baseReads===2?{sha:h('0'),commit:{tree:{sha:h('e')}}}:f.read(s);r=await prepareCodeCandidate({job,project,assignmentReview:assigned,...f,read});assert.strictEqual(r.result.state,'deferred');assert.ok(!r.evidence);
 console.log('Code candidate worker: exact private repository, replay-proof receipt, bounded source, model isolation contract, separate reviewer, and stale-revision failures verified.');
}
main().catch(e=>{console.error(e);process.exit(1)});
