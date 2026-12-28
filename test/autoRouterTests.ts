import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { evaluateAutoAssignment, processAutoQueue } from '../src/orchestrator/dashboard/autoRouter';
import { TicketAction, TicketActionStore } from '../src/orchestrator/dashboard/ticketActions';
import { TicketPublishQueue } from '../src/orchestrator/dashboard/ticketPublisher';
import { PortfolioSnapshotBoard } from '../src/orchestrator/dashboard/portfolioSnapshot';
import { TicketDetail, ticketDetailKey, writeTicketDetail } from '../src/orchestrator/dashboard/ticketDetails';
import { TicketTriage } from '../src/orchestrator/dashboard/ticketTriage';

const repo='example/private', boardName='Fixture', revision='a'.repeat(40), now=new Date().toISOString();
const make = (name:string,opts:{column?:string;status?:string;criteria?:string;title?:string;depends?:string}={}) => {
  const column=opts.column||'Ready',status=opts.status||column,title=opts.title||'Fix regression in parser',id=name;
  const rel=column+'/'+id+'.md',ticketPath='Tickets/'+rel;
  const markdown='# '+id+' - '+title+'\n\n| Field | Value |\n|---|---|\n| Status | '+status+' |\n| Depends on | '+(opts.depends||'-')+' |\n\n## Acceptance Criteria\n'+(opts.criteria||'- [ ] Regression unit tests pass')+'\n';
  const bytes=Buffer.from(markdown,'utf8'),blobSha=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  const detail:TicketDetail={key:ticketDetailKey(repo,revision,ticketPath),repository:repo,revision,ticketPath,blobSha,markdown};
  const ticket={id,title,column,status,priority:'Normal',summary:title,ticketPath:rel,detailKey:detail.key,blobSha,assignee:null};
  const action:TicketAction={id:randomUUID(),project:boardName,repository:repo,ticketPath,blobSha,kind:'assign',value:'auto',requestedAt:now};
  return {detail,ticket,action};
};
const boardFor=(rows:ReturnType<typeof make>[],writeEnabled=true):PortfolioSnapshotBoard => ({source:'snapshot',mode:'tickets',writeEnabled,board:boardName,repository:repo,revision,ticketRoot:'Tickets',asOf:now,columns:{},ready:rows.filter(r=>r.ticket.column==='Ready').map(r=>({id:r.ticket.id,title:r.ticket.title,priority:r.ticket.priority,ticketPath:r.ticket.ticketPath})),blocked:[],completedCount:0,tickets:rows.map(r=>r.ticket)});

const good=make('TEST-1'), board=boardFor([good]);
const input={...good,board,triage:[] as TicketTriage[]};
assert.equal(evaluateAutoAssignment(input).state,'selected');
assert.equal(evaluateAutoAssignment({...input,board:{...board,writeEnabled:false}}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...input,board:{...board,mode:'repository'}}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...input,conflict:true}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...input,freeProviderOffline:true}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...input,detail:{...good.detail,markdown:good.detail.markdown+'changed'}}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...input,action:{...good.action,blobSha:'f'.repeat(40)}}).state,'needs-decision');
const human=make('TEST-2',{title:'Confirm product decision',criteria:'- [ ] Owner approval required'});
assert.equal(evaluateAutoAssignment({...human,board:boardFor([human]),triage:[]}).state,'needs-decision');
const prod=make('TEST-3',{criteria:'- [ ] Deploy production'});
assert.equal(evaluateAutoAssignment({...prod,board:boardFor([prod]),triage:[]}).state,'needs-decision');
const active=make('TEST-4',{column:'Ongoing'});
assert.equal(evaluateAutoAssignment({...active,board:boardFor([active]),triage:[]}).state,'needs-decision');
const missing=make('TEST-5',{criteria:'- [x] Tests pass'});
assert.equal(evaluateAutoAssignment({...missing,board:boardFor([missing]),triage:[]}).state,'needs-decision');
const dependency=make('TEST-6',{depends:'DEP-1'});
assert.equal(evaluateAutoAssignment({...dependency,board:boardFor([dependency]),triage:[]}).state,'needs-decision');
const assist=make('TEST-7',{column:'Assistance Required',title:'Headless test verification'});
const triage:TicketTriage={repository:repo,ticketPath:assist.ticket.ticketPath,blobSha:assist.detail.blobSha,classification:'agent-ready',recommendation:'Verify the regression independently in an emulator.',checkedAt:now,current:true,board:boardName,id:assist.ticket.id,title:assist.ticket.title};
assert.equal(evaluateAutoAssignment({...assist,board:boardFor([assist]),triage:[triage]}).state,'selected');
for(const classification of ['split','human-gate'] as const)assert.equal(evaluateAutoAssignment({...assist,board:boardFor([assist]),triage:[{...triage,classification}]}).state,'needs-decision');
assert.equal(evaluateAutoAssignment({...assist,board:boardFor([assist]),triage:[{...triage,current:false}]}).state,'needs-decision');

// End-to-end local filesystem fixture; no real providers or GitHub calls.
fs.mkdirSync(path.resolve('scratch'),{recursive:true});
const root=fs.mkdtempSync(path.resolve('scratch','auto-router-fixture-'));
const config={snapshotFile:path.join(root,'portfolio.json'),inboxRoot:path.join(root,'inbox'),publishQueue:path.join(root,'queue'),publishResults:path.join(root,'results')};
for(const dir of [config.inboxRoot,config.publishQueue,config.publishResults])fs.mkdirSync(dir,{recursive:true});
const store=new TicketActionStore(config.inboxRoot,new TicketPublishQueue(config.publishQueue,config.publishResults));
const snapshot=(b:PortfolioSnapshotBoard)=>fs.writeFileSync(config.snapshotFile,JSON.stringify({schemaVersion:1,asOf:now,boards:[b]}));
const request=(r:ReturnType<typeof make>)=>store.request('assign',boardName,r.ticket.title,r.detail,{requestId:r.action.id,value:'auto'});
const split=make('TEST-8',{column:'Assistance Required'}), completed=make('TEST-9',{column:'Completed'}), stale=make('TEST-10');
const retry=make('TEST-11'), conflict=make('TEST-12'), extra=make('TEST-13');
const rows=[good,assist,split,completed,stale,retry,conflict,extra];
snapshot(boardFor(rows));for(const row of rows)writeTicketDetail(config.snapshotFile,row.detail);
fs.writeFileSync(path.join(root,'ticket-triage.json'),JSON.stringify({schemaVersion:1,entries:[triage,{...triage,ticketPath:split.ticket.ticketPath,blobSha:split.detail.blobSha,classification:'split'}]}));
for(const row of [good,assist,split,completed,retry,conflict])request(row);
store.request('assign',boardName,stale.ticket.title,{...stale.detail,blobSha:'e'.repeat(40)},{requestId:stale.action.id,value:'auto'});
// Simulate failure after a previous route was stored but before its PR job file.
const previous=store.resolveAuto(retry.action.id,retry.detail,retry.ticket.title,{state:'selected',agent:'devin-cli',reason:'Previous independent routing decision.'});
fs.unlinkSync(path.join(config.publishQueue,'publish-'+retry.action.id+'.json'));
store.request('comment',boardName,conflict.ticket.title,conflict.detail,{requestId:randomUUID(),value:'Existing queued edit.'});
const first=processAutoQueue(config);
assert.equal(first.errors,0);assert.equal(first.selected,2);assert.equal(first.needsDecision,4);assert.equal(first.retried,1);
const retryAfter=store.all().find(a=>a.id===retry.action.id)!;assert.deepEqual(retryAfter.route,previous);assert.equal(retryAfter.publication?.state,'queued');
const publishedJob=JSON.parse(fs.readFileSync(path.join(config.publishQueue,'publish-'+good.action.id+'.json'),'utf8'));
assert.deepEqual(publishedJob.mutation,{kind:'assign',ticketPath:good.detail.ticketPath,blobSha:good.detail.blobSha,value:'devin-cli'});
for(const row of [split,completed,stale,conflict])assert.equal(store.all().find(a=>a.id===row.action.id)?.state,'needs-decision');
assert.equal(processAutoQueue(config).considered,0,'rerun idempotent');
snapshot(boardFor(rows,false));request(extra);assert.equal(processAutoQueue(config).needsDecision,1);assert.equal(store.all().find(a=>a.id===extra.action.id)?.state,'needs-decision');
const batch=Array.from({length:10},(_,i)=>make('BATCH-'+i));
snapshot(boardFor(batch));for(const row of batch){writeTicketDetail(config.snapshotFile,row.detail);request(row);}
const bounded=processAutoQueue(config);assert.equal(bounded.considered,8);assert.equal(bounded.selected,8);assert.equal(processAutoQueue(config).selected,2);
assert.equal(processAutoQueue(config).considered,0);
// Direct lane: comment then Auto preserves immutable original action, defers
// until exact protected comment receipt and synced blob, queues direct only.
const directRow=make('DIRECT-1');const directLane={queue:path.join(root,'direct-queue'),results:path.join(root,'direct-results'),projects:[{name:boardName,repository:repo}]};
for(const dir of [directLane.queue,directLane.results])fs.mkdirSync(dir,{recursive:true});
const directConfig={...config,directLane};const directStore=new TicketActionStore(config.inboxRoot,new TicketPublishQueue(config.publishQueue,config.publishResults),directLane);
snapshot(boardFor([directRow]));writeTicketDetail(config.snapshotFile,directRow.detail);
const comment=directStore.request('comment',boardName,directRow.ticket.title,directRow.detail,{requestId:randomUUID(),value:'Use the existing test fixture.'});
// Force unambiguous original ordering independent of clock resolution.
const commentAt='2020-01-01T10:00:00Z';const commentFile=path.join(config.inboxRoot,'ticket-action-'+comment.id+'.json');const directCommentJob=path.join(directLane.queue,'publish-'+comment.id+'.json');
fs.writeFileSync(commentFile,JSON.stringify({...comment,requestedAt:commentAt}));fs.writeFileSync(directCommentJob,JSON.stringify({...JSON.parse(fs.readFileSync(directCommentJob,'utf8')),requestedAt:commentAt}));
directStore.request('assign',boardName,directRow.ticket.title,directRow.detail,{requestId:directRow.action.id,value:'auto'});
assert.equal(fs.existsSync(path.join(config.publishQueue,'publish-'+comment.id+'.json')),false);assert.equal(directStore.all().find(a=>a.id===comment.id)?.state,'direct-queued');
assert.equal(processAutoQueue(directConfig).deferred,1);assert.equal(directStore.all().find(a=>a.id===directRow.action.id)?.state,'waiting-for-predecessor');assert.equal(directStore.status(directRow.action.id)?.predecessorId,comment.id);
const updatedMarkdown=directRow.detail.markdown.trimEnd()+'\n\n## Factory comment ('+commentAt+')\n\n'+comment.value+'\n';const newBlob=createHash('sha1').update('blob '+Buffer.byteLength(updatedMarkdown)+'\0').update(updatedMarkdown).digest('hex');
fs.writeFileSync(path.join(directLane.results,'direct-result-'+comment.id+'.json'),JSON.stringify({id:comment.id,state:'committed',repository:repo,ticketPath:comment.ticketPath,requestedBlobSha:comment.blobSha,beforeBlobSha:comment.blobSha,afterBlobSha:newBlob,baseSha:'b'.repeat(40),commitSha:'c'.repeat(40),checkedAt:now}));
assert.equal(processAutoQueue(directConfig).deferred,1,'wait until synced comment');assert.equal(directStore.status(directRow.action.id)?.state,'waiting-for-predecessor');assert.ok(directStore.status(directRow.action.id)?.waitingReason?.includes('committed'));
const updated={...directRow,detail:{...directRow.detail,markdown:updatedMarkdown,blobSha:newBlob},ticket:{...directRow.ticket,blobSha:newBlob}};
snapshot(boardFor([updated]));writeTicketDetail(config.snapshotFile,updated.detail);
const directReport=processAutoQueue(directConfig);assert.equal(directReport.selected,1);assert.equal(directReport.errors,0);assert.equal(directStore.all().find(a=>a.id===comment.id)?.state,'committed');assert.equal(directStore.all().find(a=>a.id===directRow.action.id)?.state,'direct-queued');const directAssignment=JSON.parse(fs.readFileSync(path.join(directLane.queue,'publish-'+directRow.action.id+'.json'),'utf8'));assert.equal(directAssignment.mutation.blobSha,directRow.detail.blobSha);assert.equal(fs.existsSync(path.join(config.publishQueue,'publish-'+directRow.action.id+'.json')),false);
assert.equal(processAutoQueue(directConfig).considered,0);
console.log('Auto router: selection, negative gates, bounded local processing, exact retry, no dispatch, and idempotence passed. Fixture: '+root);
