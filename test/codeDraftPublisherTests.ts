import * as assert from 'assert';
import {createHash} from 'crypto';
import {publishReviewedCodeDraft,CodeDraftProject} from '../src/orchestrator/review/codeDraftPublisher';
import {CodeCandidateEvidence,CodeCandidateResult,CodeProject} from '../src/orchestrator/review/codeCandidateWorker';
import {ExecutionJobSpec} from '../src/orchestrator/dashboard/jobIntake';
import {GitHubError} from '../src/orchestrator/dashboard/ticketPublisher';

const blob=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
const h=(s:string)=>s.repeat(40),root=h('e'),newRoot=h('2'),head=h('3'),sourceTree=h('1'),newSourceTree=h('4'),tickets=h('f');
const repo='example/private-project',branch='main',ticket='# 001 - Fix add\n\n| Field | Value |\n|---|---|\n| Status | Ready |\n| Assignee | devin-cli |\n\n## Summary\nFix addition in \x60src/math.ts\x60.\n\n## Acceptance Criteria\n- [ ] add(2, 3) returns 5\n',before='export function add(a:number,b:number){return a-b;}\n',after='export function add(a:number,b:number){return a+b;}\n';
const diff='--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1,1 +1,1 @@\n-'+before+'+'+after;
const id='11111111-2222-4333-8444-555555555555',draftBranch='factory/code-'+id,refSuffix='/git/ref/heads/'+encodeURIComponent(draftBranch);
const project:CodeDraftProject={name:'Example',repository:repo,repositoryId:123,credentialFile:'/not-used',ticketRoot:'Tickets',writeEnabled:true,codeCandidatesEnabled:true,draftPublicationEnabled:true,workflowProof:[]};
const job:ExecutionJobSpec={schemaVersion:1,id,actionId:id,state:'queued',project:'Example',repository:repo,ticketPath:'Tickets/001.md',ticketId:'001',title:'Fix add',revision:h('a'),blobSha:blob(ticket),baseBranch:branch,provider:'devin-cli',model:'swe-2-1-medium',requiresLiveFreeEntitlement:true,objective:'Fix add\n\nFix addition in \x60src/math.ts\x60.',acceptanceCriteria:['add(2, 3) returns 5'],sourceMarkdown:ticket,createdAt:new Date().toISOString(),assignment:{publicationUrl:'https://github.com/'+repo+'/pull/7',baseSha:h('b'),headSha:h('c'),mergeSha:h('d'),reviewSessionId:'ticket-review'}};
const candidate:CodeCandidateEvidence={schemaVersion:1,id,repository:repo,revision:job.revision,ticketBlobSha:job.blobSha,path:'src/math.ts',originalBlobSha:blob(before),candidateBlobSha:blob(after),diff,before,after,implementationSessionId:'implementation-unique',implementationStartedAt:10,implementationFinishedAt:20,reviewSessionId:'review-unique',createdAt:new Date().toISOString(),review:{sessionId:'review-unique',startedAt:21,finishedAt:30,approved:true,criteria:[{criterion:'logic',passed:true}],blockingFindings:[]}};
const status:CodeCandidateResult={schemaVersion:1,id,state:'candidate-ready',message:'no tests',checkedAt:new Date().toISOString(),implementationSessionId:'implementation-unique',reviewSessionId:'review-unique'};
function fixture(opts:{overlap?:boolean;stale?:boolean;compareExtra?:boolean;nonDraft?:boolean;badMode?:boolean}={}){
 let ref=false,opened=false;const posts:Array<{suffix:string;body:any}>=[];
 const pr=()=>({draft:!opts.nonDraft,state:'open',merged:false,number:8,html_url:'https://github.com/'+repo+'/pull/8',head:{ref:draftBranch,sha:head,repo:{full_name:repo}},base:{ref:branch,sha:job.revision,repo:{full_name:repo}}});
 const tree=(sha:string,entries:any[])=>({sha,truncated:false,tree:entries});
 const dir=(p:string,s:string)=>({path:p,mode:'040000',type:'tree',sha:s});
 const file=(p:string,text:string,mode='100644')=>({path:p,mode,type:'blob',sha:blob(text),size:Buffer.byteLength(text)});
 const request=async(method:'GET'|'POST',suffix:string,body?:any)=>{
  if(method==='POST'){
   posts.push({suffix,body});
   if(suffix==='/git/blobs'){assert.strictEqual(Buffer.from(body.content,'base64').toString('utf8'),after);return{sha:blob(after)};}
   if(suffix==='/git/trees'){assert.deepStrictEqual(body,{base_tree:root,tree:[{path:candidate.path,mode:'100644',type:'blob',sha:blob(after)}]});return{sha:newRoot};}
   if(suffix==='/git/commits'){assert.deepStrictEqual(body.parents,[job.revision]);assert.strictEqual(body.tree,newRoot);return{sha:head,tree:{sha:newRoot},parents:[{sha:job.revision}]};}
   if(suffix==='/git/refs'){assert.deepStrictEqual(body,{ref:'refs/heads/'+draftBranch,sha:head});ref=true;return{ref:body.ref,object:{type:'commit',sha:head}};}
   if(suffix==='/pulls'){assert.strictEqual(body.draft,true);assert.strictEqual(body.head,draftBranch);assert.strictEqual(body.base,branch);opened=true;return pr();}
   throw Error('Unexpected POST');
  }
  if(suffix==='')return{id:123,private:true,full_name:repo,default_branch:branch,archived:false};
  if(suffix==='/commits/main')return{sha:opts.stale?h('0'):job.revision,commit:{tree:{sha:root}}};
  if(suffix==='/git/trees/'+root)return tree(root,[dir('Tickets',tickets),dir('src',sourceTree)]);
  if(suffix==='/git/trees/'+sourceTree)return tree(sourceTree,[file('math.ts',before)]);
  if(suffix==='/git/trees/'+tickets)return tree(tickets,[file('001.md',ticket)]);
  if(suffix==='/git/trees/'+newRoot)return tree(newRoot,[dir('Tickets',tickets),dir('src',newSourceTree)]);
  if(suffix==='/git/trees/'+newSourceTree)return tree(newSourceTree,[file('math.ts',after,opts.badMode?'100755':'100644')]);
  for(const s of [ticket,before,after])if(suffix==='/git/blobs/'+blob(s))return{sha:blob(s),encoding:'base64',content:Buffer.from(s).toString('base64')};
  if(suffix===refSuffix){if(!ref)throw new GitHubError(404);return{ref:'refs/heads/'+draftBranch,object:{type:'commit',sha:head}};}
  if(suffix==='/git/commits/'+head)return{sha:head,tree:{sha:newRoot},parents:[{sha:job.revision}]};
  if(suffix==='/pulls?state=open&per_page=100')return opts.overlap?[{number:9,head:{ref:'feature/other',repo:{full_name:repo}}}]:[];
  if(suffix==='/pulls/9/files?per_page=100')return[{filename:candidate.path}];
  if(suffix==='/compare/'+job.revision+'...'+head)return{status:'ahead',ahead_by:1,behind_by:0,total_commits:1,base_commit:{sha:job.revision},merge_base_commit:{sha:job.revision},commits:[{sha:head,parents:[{sha:job.revision}]}],files:[{filename:candidate.path,status:'modified',sha:blob(after)},...(opts.compareExtra?[{filename:'src/other.ts',status:'modified',sha:h('9')}]:[])]};
  if(suffix==='/pulls?state=all&head='+encodeURIComponent('example:'+draftBranch)+'&per_page=100')return opened?[{number:8}]:[];
  if(suffix==='/pulls/8')return pr();
  throw Error('Unexpected GET '+suffix);
 };
 return {request,posts};
}
async function main(){
 let f=fixture();
 let r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'draft-published');assert.strictEqual(r.url,'https://github.com/'+repo+'/pull/8');
 assert.deepStrictEqual(f.posts.map(x=>x.suffix),['/git/blobs','/git/trees','/git/commits','/git/refs','/pulls']);
 r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'draft-published');assert.strictEqual(f.posts.length,5,'No duplicate PR or branch');
 f=fixture();r=await publishReviewedCodeDraft({job,project:{...project,draftPublicationEnabled:false},candidate,status,...f});assert.strictEqual(r.state,'deferred');assert.strictEqual(f.posts.length,0);
 f=fixture();r=await publishReviewedCodeDraft({job,project:{...project,workflowProof:[{path:'.github/workflows/ci.yml',sha:h('f')}]},candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.strictEqual(f.posts.length,0);
 f=fixture({overlap:true});r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.strictEqual(f.posts.length,0);
 f=fixture({stale:true});r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.strictEqual(f.posts.length,0);
 f=fixture();r=await publishReviewedCodeDraft({job,project,candidate:{...candidate,reviewSessionId:'implementation-unique'},status,...f});assert.strictEqual(r.state,'blocked');assert.strictEqual(f.posts.length,0);
 f=fixture({compareExtra:true});r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.ok(!f.posts.some(p=>p.suffix==='/pulls'));
 f=fixture({badMode:true});r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.ok(!f.posts.some(p=>p.suffix==='/git/refs'||p.suffix==='/pulls'));
 f=fixture({nonDraft:true});r=await publishReviewedCodeDraft({job,project,candidate,status,...f});assert.strictEqual(r.state,'blocked');assert.ok(!r.url);
 console.log('Code draft publisher: exact private scope, one immutable candidate commit, fresh isolated branch, draft only, overlap/stale/tamper rejection, idempotent retry; no real GitHub writes.');
}
main().catch(e=>{console.error(e);process.exit(1)});
