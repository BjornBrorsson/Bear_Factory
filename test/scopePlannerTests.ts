import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { prepareScopePlan,processScopePlanQueue,ScopePlannerProject,ScopePlannerConfig,ScopePlanningSession } from '../src/orchestrator/review/scopePlannerWorker';
import { PortfolioSnapshotBoard } from '../src/orchestrator/dashboard/portfolioSnapshot';
import { ticketDetailKey,writeTicketDetail,TicketDetail } from '../src/orchestrator/dashboard/ticketDetails';
import { readScopePlans } from '../src/orchestrator/dashboard/scopePlanVisibility';
const repository='example/private',repoId=10,revision='a'.repeat(40),treeSha='b'.repeat(40),ticketsSha='c'.repeat(40),backlogSha='d'.repeat(40),readySha='e'.repeat(40),srcSha='f'.repeat(40),ticketPath='Backlog/Ready/TEST-1.md',fullPath='Tickets/'+ticketPath;
const gitBlob=(md:string)=>createHash('sha1').update('blob '+Buffer.byteLength(md)+'\0').update(md).digest('hex');
const original='func emit_bands():\n    return 17 # SOURCE_CONTENT_MUST_NOT_ENTER_MODEL\n';
const alternate='func viewport():\n    return 1\n';
const target='src/portrait_renderer.gd',other='src/viewport_helper.gd';
const baseMarkdown='# TEST-1 - Fix portrait renderer band emission\n\n| Field | Value |\n|---|---|\n| **ID** | TEST-1 |\n| **Status** | Backlog |\n| **Assignee** | - |\n\n## Summary\nPortrait renderer misses a deterministic terrain band.\n\n## Acceptance Criteria\n- [ ] Verify deterministic band emission for narrow viewport using existing headless suite.\n\n## Work Log\n- UNRELATED_HISTORY_MUST_NOT_ENTER_MODEL\n';
const rootDir=path.resolve('scratch');fs.mkdirSync(rootDir,{recursive:true});const fixture=fs.mkdtempSync(path.join(rootDir,'scope-planner-'));
const project:ScopePlannerProject={name:'Example project',repository,repositoryId:repoId,credentialFile:path.join(fixture,'unused.token'),writeEnabled:true,scopePlanningEnabled:true,sourceRoots:['src']};
function make(markdown=baseMarkdown,source=original){
 const sha=gitBlob(markdown),key=ticketDetailKey(repository,revision,fullPath),asOf=new Date().toISOString();
 const ticket={id:'TEST-1',title:'Fix portrait renderer band emission',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Portrait renderer misses a deterministic terrain band.',ticketPath,assignee:null,detailKey:key,blobSha:sha};
 const board:PortfolioSnapshotBoard={board:project.name,repository,source:'snapshot',asOf,mode:'tickets',writeEnabled:true,revision,ticketRoot:'Tickets',columns:{Backlog:1},tickets:[ticket],ready:[{id:ticket.id,title:ticket.title,priority:ticket.priority,ticketPath}],blocked:[],completedCount:0,repoStatus:{defaultBranch:'main',private:true,pushedAt:null,openPrs:[],openPrsAvailable:true}};
 const detail:TicketDetail={key,repository,revision,ticketPath:fullPath,blobSha:sha,markdown};
 const file=(path:string,text:string)=>({path,mode:'100644',type:'blob',sha:gitBlob(text),size:Buffer.byteLength(text)});
 const dir=(path:string,sha:string)=>({path,mode:'040000',type:'tree',sha});
 const rootRows=[dir('Tickets',ticketsSha),dir('src',srcSha)],srcRows=[file('portrait_renderer.gd',source),file('viewport_helper.gd',alternate)];
 const recursive=[...rootRows,dir('Tickets/Backlog',backlogSha),dir('Tickets/Backlog/Ready',readySha),file(fullPath,markdown),file(target,source),file(other,alternate)];
 const blobs=new Map([[sha,markdown],[gitBlob(source),source],[gitBlob(alternate),alternate]]);
 let calls:string[]=[],prompts:string[]=[],planCalls=0,reviewCalls=0;let repo:any={private:true,archived:false,id:repoId,full_name:repository,default_branch:'main'},branchRevision=revision,inventoryTruncated=false,wrongTicket=false,moveAfterReview=false;
 const read=async(suffix:string)=>{calls.push(suffix);if(suffix==='')return repo;if(suffix==='/commits/main')return{sha:branchRevision,commit:{tree:{sha:treeSha}}};
  if(suffix==='/git/trees/'+treeSha+'?recursive=1')return{sha:treeSha,truncated:inventoryTruncated,tree:recursive};
  const dirs=new Map([[treeSha,rootRows],[ticketsSha,[dir('Backlog',backlogSha)]],[backlogSha,[dir('Ready',readySha)]],[readySha,[file('TEST-1.md',markdown)]],[srcSha,srcRows]]);
  if(suffix.startsWith('/git/trees/')){const sha=suffix.slice('/git/trees/'.length);return{sha,truncated:false,tree:dirs.get(sha)};}
  if(suffix.startsWith('/git/blobs/')){const sha=suffix.slice('/git/blobs/'.length),md=blobs.get(sha);if(md===undefined)throw Error('Unknown blob');return{sha,encoding:'base64',content:Buffer.from(wrongTicket&&sha===detail.blobSha?'wrong bytes':md).toString('base64')};}
  throw Error('Unexpected non-read-only request');};
 let planPath=target,reviewPath=target,planRaw:string|undefined,reviewRaw:string|undefined,reviewId='review-session';
 const response=(id:string,selected:string,raw?:string):ScopePlanningSession=>({sessionId:id,startedAt:Date.now(),finishedAt:Date.now(),raw:raw??JSON.stringify({decision:'single-file',path:selected,reason:'The single tracked file matches the technical objective.'})});
 const plan=async(prompt:string)=>{planCalls++;prompts.push(prompt);return response('plan-session',planPath,planRaw);};
 const review=async(prompt:string)=>{reviewCalls++;prompts.push(prompt);if(moveAfterReview)branchRevision='1'.repeat(40);return response(reviewId,reviewPath,reviewRaw);};
 return {board,ticket,detail,read,plan,review,prompts,calls,counts:()=>[planCalls,reviewCalls],setRepo:(v:any)=>repo={...repo,...v},setRevision:(v:string)=>branchRevision=v,setTruncated:()=>inventoryTruncated=true,setWrongTicket:()=>wrongTicket=true,setMove:()=>moveAfterReview=true,setPlan:(v:string)=>planPath=v,setReview:(v:string)=>reviewPath=v,setPlanRaw:(v:string)=>planRaw=v,setReviewRaw:(v:string)=>reviewRaw=v,setSameSession:()=>reviewId='plan-session'};
}
const run=(f:ReturnType<typeof make>,extra:any={})=>prepareScopePlan({board:f.board,ticket:f.ticket,detail:f.detail,project,triage:[],read:f.read,plan:f.plan,review:f.review,...extra});
async function main(){
 const f=make(),positive=await run(f);assert.equal(positive.state,'scope-ready',JSON.stringify(positive));assert.equal(positive.selectedPath,target);assert.equal(positive.selectedBlobSha,gitBlob(original));assert.equal(positive.detailKey,f.detail.key);assert.equal(positive.planningSessionId,'plan-session');assert.equal(positive.reviewSessionId,'review-session');assert.deepEqual(f.counts(),[1,1]);assert.ok(f.prompts.every(t=>!t.includes('SOURCE_CONTENT_MUST_NOT_ENTER_MODEL')&&!t.includes('UNRELATED_HISTORY_MUST_NOT_ENTER_MODEL')&&!t.includes(project.credentialFile)));assert.ok(!JSON.stringify(positive).includes(original));
 const same=make();same.setSameSession();assert.equal((await run(same)).state,'blocked');
 const disagree=make();disagree.setReview(other);assert.equal((await run(disagree)).state,'split');
 const stale=make();stale.setMove();assert.equal((await run(stale)).state,'deferred');
 const unsafe=make();unsafe.setPlan('src/auth/config.ts');assert.equal((await run(unsafe)).state,'blocked');assert.deepEqual(unsafe.counts(),[1,0]);
 const malformed=make();malformed.setPlanRaw('{"decision":"single-file","decision":"split","path":"'+target+'"}');assert.equal((await run(malformed)).state,'blocked');assert.deepEqual(malformed.counts(),[1,0]);
 const reviewerReject=make();reviewerReject.setReviewRaw('{"decision":"split"}');assert.equal((await run(reviewerReject)).state,'split');
 const sourceSecret=make(baseMarkdown,'const api_key = "'+('a'.repeat(36))+'";\n');assert.equal((await run(sourceSecret)).state,'blocked');assert.deepEqual(sourceSecret.counts(),[1,0]);
 for(const field of [{private:false},{id:repoId+1},{archived:true},{full_name:'wrong/repo'},{default_branch:'different'}]){const bad=make();bad.setRepo(field);assert.equal((await run(bad)).state,'deferred');assert.deepEqual(bad.counts(),[0,0]);}
 const wrongRevision=make();wrongRevision.setRevision('2'.repeat(40));assert.equal((await run(wrongRevision)).state,'deferred');assert.deepEqual(wrongRevision.counts(),[0,0]);
 const wrongTicket=make();wrongTicket.setWrongTicket();assert.notEqual((await run(wrongTicket)).state,'scope-ready');assert.deepEqual(wrongTicket.counts(),[0,0]);
 const truncated=make();truncated.setTruncated();assert.equal((await run(truncated)).state,'deferred');assert.deepEqual(truncated.counts(),[0,0]);
 const gates=[
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Owner approval required for subjective look-and-feel and visual review.')),
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Fix legal compliance and release deployment.')),
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Add regression tests and verify deterministic results.')),
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Verify `src/portrait_renderer.gd` and `src/viewport_helper.gd` deterministic output.')),
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Fix art direction and character models.')),
  make(baseMarkdown.replace('Verify deterministic band emission for narrow viewport using existing headless suite.','Verify visuell granskning och godkännande.')),
  make(baseMarkdown+'\napi_key = "'+('a'.repeat(40))+'"\n')
 ];for(const gate of gates){assert.notEqual((await run(gate)).state,'scope-ready');assert.equal(gate.calls.length,0);assert.deepEqual(gate.counts(),[0,0]);}
 const offline=make();assert.equal((await run(offline,{freeProviderOffline:true})).state,'deferred');assert.equal(offline.calls.length,0);
 const conflict=make();assert.equal((await run(conflict,{conflict:true})).state,'blocked');assert.equal(conflict.calls.length,0);
 const assigned=make();assigned.ticket.assignee='devin-cli' as any;assert.equal((await run(assigned)).state,'blocked');assert.equal(assigned.calls.length,0);
 const openPr=make();openPr.board.repoStatus!.openPrs=[{number:1,title:'Fix TEST-1',state:'open',draft:false,updatedAt:new Date().toISOString(),url:'https://github.com/'+repository+'/pull/1',author:'example'}];assert.equal((await run(openPr)).state,'blocked');assert.equal(openPr.calls.length,0);
 const gateTriage=make();assert.equal((await run(gateTriage,{triage:[{repository,ticketPath,blobSha:gateTriage.detail.blobSha,classification:'human-gate',current:true,board:project.name,id:'TEST-1',title:'example',checkedAt:new Date().toISOString(),recommendation:'human'}]})).state,'split');assert.equal(gateTriage.calls.length,0);
 const queue=make();const scopeDir=path.join(fixture,'scope-plans'),inbox=path.join(fixture,'inbox'),jobs=path.join(fixture,'jobs');for(const d of [scopeDir,inbox,jobs])fs.mkdirSync(d,{mode:0o750});
 const snapshotFile=path.join(fixture,'portfolio.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:queue.board.asOf,boards:[queue.board]}));writeTicketDetail(snapshotFile,queue.detail);
 const config:ScopePlannerConfig={schemaVersion:1,enabled:true,projects:[project],snapshotFile,resultsDirectory:scopeDir,inboxRoot:inbox,jobDirectory:jobs,runner:{user:'factory-example',home:'/var/lib/factory-example',executable:'/var/lib/factory-example/.local/bin/devin',model:'swe-2-1-medium',inputDirectory:'/var/lib/factory-review-input'}};
 const runtime={read:async(_project:ScopePlannerProject,suffix:string)=>queue.read(suffix),plan:queue.plan,review:queue.review};
 const report=await processScopePlanQueue(config,runtime);assert.equal(report.scopeReady,1,JSON.stringify(report));assert.equal(report.considered,1);assert.deepEqual(fs.readdirSync(inbox),[]);assert.deepEqual(fs.readdirSync(jobs),[]);assert.equal(readScopePlans(scopeDir,[queue.board]).rows[0].state,'scope-ready');
 const repeated=await processScopePlanQueue(config,runtime);assert.equal(repeated.alreadyPlanned,1);assert.deepEqual(queue.counts(),[1,1]);
 await assert.rejects(processScopePlanQueue({...config,runner:{...config.runner,model:'paid-other'}},runtime));await assert.rejects(processScopePlanQueue({...config,enabled:false},runtime));assert.deepEqual(queue.counts(),[1,1]);
 console.log('Scope planner tests passed: read-only private/branch/blob identity, bounded technical gates, no source content in model prompts, independent matching suggestions, CLI queue receipt and idempotence.');
}
main().catch(e=>{console.error(e);process.exit(1)});
