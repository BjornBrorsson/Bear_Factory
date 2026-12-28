import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { readExecutionJobs } from './jobVisibility';

function waitForPort(child:ChildProcess):Promise<number>{
 return new Promise((resolve,reject)=>{
  let text='',settled=false;
  const timer=setTimeout(()=>{if(!settled){settled=true;reject(Error('Dashboard CLI did not start'));}},15000);
  child.stdout?.on('data',chunk=>{
   text+=chunk.toString();const m=text.match(/Factory dashboard listening locally on http:\/\/127\.0\.0\.1:(\d+)/);
   if(m&&!settled){settled=true;clearTimeout(timer);resolve(Number(m[1]))}
  });
  child.once('error',e=>{if(!settled){settled=true;clearTimeout(timer);reject(e)}});
  child.once('exit',code=>{if(!settled){settled=true;clearTimeout(timer);reject(Error('Dashboard exited '+code))}});
 });
}
class FakeNode {
 tagName:string;id:string;childNodes:any[]=[];children:any[]=this.childNodes;options:any[]=[];value='';textContent='';checked=false;hidden=false;disabled=false;dataset:any={};classList={toggle(){}};
 constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.id=id}
 append(...nodes:any[]){this.childNodes.push(...nodes);if(this.tagName==='SELECT')this.options=this.childNodes}
 replaceChildren(...nodes:any[]){this.childNodes=nodes;this.children=nodes;if(this.tagName==='SELECT')this.options=nodes}
 addEventListener(){} setAttribute(){} removeAttribute(){} focus(){} getAttribute(){return '#jobs'}
 set selectedIndex(n:number){this.value=this.options[n]?.value||''}
}
async function smokeRender(html:string,script:string,overview:any){
 const nodes:Record<string,FakeNode>={};
 for(const m of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g))nodes[m[2]]=new FakeNode(m[1],m[2]);
 const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
 const box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#jobs'},history:{replaceState(){}},Option:function(label:string,value:string){return {textContent:label,value}},fetch:async()=>({ok:true,status:200,text:async()=>JSON.stringify(overview)}),setInterval(){},console};
 new vm.Script(script).runInNewContext(box);
 await new Promise(resolve=>setTimeout(resolve,30));
 assert.equal(nodes.pageTitle.textContent,'Execution jobs');
 assert.equal(nodes.jobList.children.length,13);
 assert.equal(nodes.jobStats.children.length,6);
 const descendants=(n:any):any[]=>[n,...(n.childNodes||[]).flatMap(descendants)];
 const links=descendants(nodes.jobList).filter(n=>n?.tagName==='A');
 assert.ok(links.some(n=>n.href==='https://github.com/example/private/pull/42'&&n.textContent.includes('tests verified')));
 assert.ok(links.some(n=>n.href==='https://github.com/example/private/pull/43'&&n.textContent.includes('awaiting tests')));
 assert.ok(!links.some(n=>typeof n.href==='string'&&n.href.includes('untrusted.example')));
 assert.equal(nodes.error.textContent,''); // CLI reports daemon offline through the existing warning banner; reset below if needed.
}
async function main(){
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'jobs-dashboard-test-'));
 let child:ChildProcess|undefined;
 try{
  const jobs=path.join(root,'jobs'),results=path.join(root,'results'),publications=path.join(root,'publications'),tests=path.join(root,'tests');fs.mkdirSync(jobs,{mode:0o750});fs.mkdirSync(results,{mode:0o750});fs.mkdirSync(publications,{mode:0o750});fs.mkdirSync(tests,{mode:0o750});
  const now=new Date().toISOString();
  const project='Synthetic demo',repository='example/private',ticketId='DEMO-1',ticketPath='Tickets/Backlog/demo.md',detailKey='a'.repeat(64),blobSha='b'.repeat(40);
  const t={id:ticketId,title:'Demo ticket',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Synthetic fixture',ticketPath:'Backlog/demo.md',detailKey,blobSha};
  const board={board:project,mode:'tickets',writeEnabled:true,repoStatus:{private:true,defaultBranch:'main',pushedAt:null,openPrs:[],openPrsAvailable:true},columns:{Backlog:1},repository,ticketRoot:'Tickets',revision:'c'.repeat(40),tickets:[t],ready:[],blocked:[],completedCount:0,source:'snapshot',asOf:now};
  const snapshotFile=path.join(root,'snapshot.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:now,boards:[board]}));
  const queued=randomUUID(),deferred=randomUUID(),blocked=randomUUID(),candidate=randomUUID(),invalidProof=randomUUID(),invalid=randomUUID(),orphan=randomUUID(),publicationDeferred=randomUUID(),publicationBlocked=randomUUID(),badOrigin=randomUUID(),badBase=randomUUID(),badReview=randomUUID(),awaitingTests=randomUUID(),blockedTests=randomUUID(),noPolicy=randomUUID();
  const hide='PRIVATE-SOURCE-MUST-NOT-LEAK-xyz';
  const write=(dir:string,name:string,value:unknown)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{mode:0o640});
  function job(id:string){return {schemaVersion:1,id,actionId:id,state:'queued',project,repository,ticketPath,ticketId,provider:'devin-cli',model:'swe-2-1-medium',revision:'c'.repeat(40),requiresLiveFreeEntitlement:true,createdAt:now,sourceMarkdown:hide,objective:hide,acceptanceCriteria:[hide],title:hide,assignment:{reviewSessionId:hide}}}
  for(const id of [queued,blocked,candidate,invalidProof,publicationDeferred,publicationBlocked,badOrigin,badBase,badReview,awaitingTests,blockedTests,noPolicy])write(jobs,'job-'+id+'.json',job(id));
  write(jobs,'job-'+invalid+'.json',{...job(invalid),state:'unknown'});
  for(const id of [queued,deferred,invalid])write(jobs,'deferred-'+id+'.json',{schemaVersion:1,id,state:'deferred',reason:hide,checkedAt:now});
  const outcome=(id:string,state:string,extra:object={})=>({schemaVersion:1,id,state,message:hide,checkedAt:now,...extra});
  write(results,'code-result-'+blocked+'.json',outcome(blocked,'blocked'));
  write(results,'code-result-'+candidate+'.json',outcome(candidate,'candidate-ready',{implementationSessionId:'implementation-123',reviewSessionId:'review-456'}));
  write(results,'code-result-'+invalidProof+'.json',outcome(invalidProof,'candidate-ready',{implementationSessionId:'same',reviewSessionId:'same'}));
  write(results,'code-result-'+orphan+'.json',outcome(orphan,'blocked'));
  for(const id of [publicationDeferred,publicationBlocked,badOrigin,badBase,badReview,awaitingTests,blockedTests,noPolicy])write(results,'code-result-'+id+'.json',outcome(id,'candidate-ready',{implementationSessionId:'implementation-'+id,reviewSessionId:'review-'+id}));
  const receipt=(id:string,state:string,extra:object={})=>({schemaVersion:1,id,state,checkedAt:now,message:hide,...extra});
  const validReceipt={baseSha:'c'.repeat(40),headSha:'d'.repeat(40),url:'https://github.com/example/private/pull/42'};
  write(publications,'code-publication-'+candidate+'.json',receipt(candidate,'draft-published',{...validReceipt,implementationSessionId:'implementation-123',reviewSessionId:'review-456'}));
  write(publications,'code-publication-'+publicationDeferred+'.json',receipt(publicationDeferred,'deferred',{url:'https://untrusted.example/should-never-be-shown'}));
  write(publications,'code-publication-'+publicationBlocked+'.json',receipt(publicationBlocked,'blocked'));
  write(publications,'code-publication-'+badOrigin+'.json',receipt(badOrigin,'draft-published',{...validReceipt,url:'https://untrusted.example/example/private/pull/42'}));
  write(publications,'code-publication-'+badBase+'.json',receipt(badBase,'draft-published',{...validReceipt,baseSha:'e'.repeat(40)}));
  write(publications,'code-publication-'+badReview+'.json',receipt(badReview,'draft-published',{...validReceipt,reviewSessionId:'wrong-review'}));
  write(publications,'code-publication-'+invalidProof+'.json',receipt(invalidProof,'draft-published',validReceipt));
  write(publications,'code-publication-'+orphan+'.json',receipt(orphan,'draft-published',validReceipt));
  for(const [index,id] of [awaitingTests,blockedTests,noPolicy].entries())write(publications,'code-publication-'+id+'.json',receipt(id,'draft-published',{...validReceipt,url:'https://github.com/example/private/pull/'+(43+index)}));
  const testReceipt=(id:string,state:string,extra:object={})=>({schemaVersion:1,id,state,checkedAt:now,message:hide,...extra});
  const validTest={headSha:validReceipt.headSha,baseSha:validReceipt.baseSha,testSessionId:'ci-session-xyz',runId:123456,jobId:234567,checkRunId:345678,testName:hide,startedAt:new Date(Date.parse(now)-1000).toISOString(),finishedAt:now};
  write(tests,'code-test-'+awaitingTests+'.json',testReceipt(awaitingTests,'awaiting-tests'));
  write(tests,'code-test-'+blockedTests+'.json',testReceipt(blockedTests,'blocked',{headSha:validReceipt.headSha,baseSha:validReceipt.baseSha}));
  write(tests,'code-test-'+noPolicy+'.json',testReceipt(noPolicy,'no-policy'));
  write(tests,'code-test-'+badOrigin+'.json',testReceipt(badOrigin,'tests-verified',validTest));
  write(tests,'code-test-'+orphan+'.json',testReceipt(orphan,'tests-verified',validTest));
  const actions=[{id:deferred,kind:'assign' as const,project,repository,ticketPath}];
  for(const invalidTest of [{headSha:'f'.repeat(40)},{baseSha:'f'.repeat(40)},{headSha:undefined},{testSessionId:''},{runId:0},{jobId:-1},{checkRunId:'345678'},{finishedAt:'not a date'},{startedAt:new Date(Date.parse(now)+1000).toISOString()},{finishedAt:new Date(Date.parse(now)+1000).toISOString()},{checkedAt:new Date(Date.parse(now)-1000).toISOString()}]){
   write(tests,'code-test-'+candidate+'.json',testReceipt(candidate,'tests-verified',{...validTest,...invalidTest}));
   const rejected=readExecutionJobs(jobs,results,[board],actions,publications,tests).rows.find(r=>r.id===candidate);
   assert.equal(rejected?.status,'draft-published');assert.equal(rejected?.tests,undefined);assert.equal(rejected?.publication?.url,validReceipt.url);
  }
  write(tests,'code-test-'+candidate+'.json',testReceipt(candidate,'tests-verified',validTest));
  const direct=readExecutionJobs(jobs,results,[board],actions,publications,tests);
  assert.equal(direct.available,true);assert.equal(direct.runnerResultsAvailable,true);
  assert.deepEqual(direct.counts,{queued:2,deferred:1,blocked:1,'candidate-ready':5,'draft-published':3,'tests-verified':1});
  assert.equal(direct.invalidRecords,10);assert.equal(direct.publicationReceiptsAvailable,true);assert.equal(direct.testReceiptsAvailable,true);
  assert.equal(direct.rows.find(r=>r.id===deferred)?.ticketId,ticketId);
  assert.equal(direct.rows.find(r=>r.id===blocked)?.severity,'bad');
  assert.equal(direct.rows.find(r=>r.id===candidate)?.severity,'good');
  assert.equal(direct.rows.find(r=>r.id===candidate)?.status,'tests-verified');
  assert.equal(direct.rows.find(r=>r.id===candidate)?.tests?.reason,'Tests verified · not merged.');
  assert.equal(direct.rows.find(r=>r.id===awaitingTests)?.status,'draft-published');
  assert.equal(direct.rows.find(r=>r.id===awaitingTests)?.tests?.state,'awaiting-tests');
  assert.equal(direct.rows.find(r=>r.id===blockedTests)?.status,'draft-published');
  assert.equal(direct.rows.find(r=>r.id===blockedTests)?.tests?.severity,'bad');
  assert.equal(direct.rows.find(r=>r.id===noPolicy)?.tests?.state,'no-policy');
  assert.equal(direct.rows.find(r=>r.id===badOrigin)?.tests,undefined);
  assert.ok(!JSON.stringify(direct).includes('ci-session-xyz'));assert.ok(!JSON.stringify(direct).includes('testName'));assert.ok(!JSON.stringify(direct).includes('checkRunId'));
  assert.equal(direct.rows.find(r=>r.id===candidate)?.candidateReviewed,true);
  assert.equal(direct.rows.find(r=>r.id===candidate)?.publication?.url,validReceipt.url);
  assert.equal(direct.rows.find(r=>r.id===publicationDeferred)?.status,'candidate-ready');
  assert.equal(direct.rows.find(r=>r.id===publicationDeferred)?.publication?.state,'deferred');
  assert.equal(direct.rows.find(r=>r.id===publicationDeferred)?.publication?.url,undefined);
  assert.equal(direct.rows.find(r=>r.id===publicationBlocked)?.publication?.severity,'bad');
  assert.equal(direct.rows.find(r=>r.id===badOrigin)?.publication,undefined);
  assert.equal(direct.rows.find(r=>r.id===badBase)?.publication,undefined);
  assert.equal(direct.rows.find(r=>r.id===badReview)?.publication,undefined);
  assert.ok(!JSON.stringify(direct).includes('untrusted.example'));
  assert.equal(direct.rows.find(r=>r.id===queued)?.status,'queued');
  assert.equal(direct.rows.some(r=>r.id===invalid),false);
  assert.ok(!JSON.stringify(direct).includes(hide));assert.ok(!JSON.stringify(direct).includes('review-456'));assert.ok(!JSON.stringify(direct).includes('Backlog/demo.md'));
  assert.equal(readExecutionJobs(undefined).configured,false);
  assert.equal(readExecutionJobs(path.join(root,'missing')).available,false);
  assert.equal(readExecutionJobs(jobs,path.join(root,'missing')).runnerResultsAvailable,false);
  assert.equal(readExecutionJobs(jobs,results,[board],actions,path.join(root,'missing')).publicationReceiptsAvailable,false);
  assert.equal(readExecutionJobs(jobs,results,[board],actions,results).publicationReceiptsAvailable,false);
  assert.equal(readExecutionJobs(jobs,results,[board],actions,publications,path.join(root,'missing')).testReceiptsAvailable,false);
  assert.equal(readExecutionJobs(jobs,results,[board],actions,publications,results).testReceiptsAvailable,false);
  child=spawn(process.execPath,[path.join(parent,'dist','cli.js'),'dashboard','--port','0','--no-local-boards','--snapshot',snapshotFile,'--jobs',jobs,'--code-results',results,'--code-publications',publications,'--code-tests',tests],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const port=await waitForPort(child),base='http://127.0.0.1:'+port;
  const resp=await fetch(base+'/api/overview');assert.equal(resp.status,200);const payload:any=await resp.json();
  assert.deepEqual(payload.executionJobs.counts,direct.counts);assert.equal(payload.executionJobs.rows.find((row:any)=>row.id===candidate).status,'tests-verified');
  assert.ok(!JSON.stringify(payload.executionJobs).includes(hide));assert.ok(!JSON.stringify(payload.executionJobs).includes('sourceMarkdown'));assert.ok(!JSON.stringify(payload.executionJobs).includes('objective'));
  const h=await (await fetch(base+'/')).text(),script=await (await fetch(base+'/app.js')).text();
  assert.ok(h.includes('Execution jobs'));assert.ok(h.includes('id="jobList"'));new vm.Script(script);
  const ids=new Set([...h.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
  for(const m of script.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
  await smokeRender(h,script,{...payload,warning:undefined});
  assert.equal((await fetch(base+'/api/overview',{method:'POST'})).status,405);
  assert.equal((await fetch(base+'/api/jobs',{method:'POST'})).status,405);
  console.log('Job dashboard tests passed through real loopback CLI HTTP entry point, bounded draft publication and exact-head CI receipts, safe projections and synthetic DOM smoke render.');
 }finally{
  if(child&&!child.killed){child.kill();await new Promise<void>(resolve=>{if(child!.exitCode!==null)resolve();else child!.once('exit',()=>resolve())})}
  const actual=fs.realpathSync(root);if(path.dirname(actual)!==parent||!path.basename(actual).startsWith('jobs-dashboard-test-'))throw Error('test-cleanup-scope');fs.rmSync(actual,{recursive:true});
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
