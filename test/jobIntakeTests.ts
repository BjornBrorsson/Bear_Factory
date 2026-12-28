import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { processJobIntake, evaluateJobIntake, ExecutionJobSpec } from '../src/orchestrator/dashboard/jobIntake';
import { TicketActionStore } from '../src/orchestrator/dashboard/ticketActions';
import { TicketPublishQueue } from '../src/orchestrator/dashboard/ticketPublisher';
import { TicketParser } from '../src/ticketParser';
import { writeTicketDetail, TicketDetail, ticketDetailKey } from '../src/orchestrator/dashboard/ticketDetails';
import { PortfolioSnapshotBoard } from '../src/orchestrator/dashboard/portfolioSnapshot';
import { TicketTriage } from '../src/orchestrator/dashboard/ticketTriage';

const repo='example/private', boardName='Fixture', revisions={pre:'a'.repeat(40),head:'b'.repeat(40),merge:'c'.repeat(40)}, timestamp=new Date(Date.now()+60000).toISOString();
const hash=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
fs.mkdirSync(path.resolve('scratch'),{recursive:true});
const root=fs.mkdtempSync(path.resolve('scratch','job-intake-fixture-'));
const config={snapshotFile:path.join(root,'portfolio.json'),inboxRoot:path.join(root,'inbox'),publishQueue:path.join(root,'publish-queue'),publishResults:path.join(root,'publish-results'),jobDirectory:path.join(root,'jobs'),reviewResults:path.join(root,'review-results')};
for(const dir of [config.inboxRoot,config.publishQueue,config.publishResults,config.reviewResults])fs.mkdirSync(dir,{recursive:true,mode:0o750});
const store=new TicketActionStore(config.inboxRoot,new TicketPublishQueue(config.publishQueue,config.publishResults));

function make(id:string,opts:{column?:string;status?:string;title?:string;acceptance?:string;summary?:string;auto?:boolean;reviewSession?:boolean;provider?:string;merged?:boolean;currentAssignee?:string}={}){
  const column=opts.column||'Ready',title=opts.title||'Fix regression in parser',rel=column+'/'+id+'.md',ticketPath='Tickets/'+rel,provider=opts.provider||'devin-cli',actionId=randomUUID();
  const original='# '+id+' - '+title+'\n\n| Field | Value |\n|---|---|\n| Status | '+(opts.status||column)+' |\n| Assignee | - |\n\n## Summary\n'+(opts.summary||'Fix regression with a deterministic unit test.')+'\n\n## Acceptance Criteria\n'+(opts.acceptance||'- [ ] Regression unit tests pass')+'\n';
  const pre:TicketDetail={repository:repo,revision:revisions.pre,ticketPath,key:ticketDetailKey(repo,revisions.pre,ticketPath),blobSha:hash(original),markdown:original};
  const action=store.request('assign',boardName,title,pre,{requestId:actionId,value:opts.auto?'auto':provider});
  if(opts.auto)store.resolveAuto(action.id,pre,title,{state:'selected',agent:provider,reason:'Owner selected technical routing.'});
  const markdown=TicketParser.updateTicketAssignee(original,opts.currentAssignee||provider),detail:TicketDetail={repository:repo,revision:revisions.merge,ticketPath,key:ticketDetailKey(repo,revisions.merge,ticketPath),blobSha:hash(markdown),markdown};
  const ticket={id,title,column,status:opts.status||column,priority:'Normal',summary:title,ticketPath:rel,detailKey:detail.key,blobSha:detail.blobSha,assignee:opts.currentAssignee||provider};
  const publication={id:action.id,state:'published',completedAt:timestamp,url:'https://github.com/'+repo+'/pull/123'};
  const review={id:action.id,state:(opts.merged===false?'review-approved':'merged') as 'review-approved'|'merged',checkedAt:timestamp,headSha:revisions.head,baseSha:revisions.pre,mergeSha:revisions.merge,reviewSessionId:opts.reviewSession===false?undefined:'separate-reviewer-'+id,message:'Fixture review receipt.'};
  fs.writeFileSync(path.join(config.publishResults,'publish-'+action.id+'.json'),JSON.stringify(publication),{mode:0o640});
  fs.writeFileSync(path.join(config.reviewResults,'review-'+action.id+'.json'),JSON.stringify(review),{mode:0o640});
  writeTicketDetail(config.snapshotFile,detail);
  return {action:store.all().find(a=>a.id===action.id)!,detail,ticket,review};
}
function boardFor(rows:ReturnType<typeof make>[],writeEnabled=true):PortfolioSnapshotBoard{
  return {source:'snapshot',mode:'tickets',writeEnabled,repoStatus:{private:true,defaultBranch:'main',pushedAt:timestamp,openPrsAvailable:true,openPrs:[]},repository:repo,revision:revisions.merge,asOf:timestamp,board:boardName,ticketRoot:'Tickets',columns:{},ready:rows.filter(r=>r.ticket.column==='Ready').map(r=>({id:r.ticket.id,title:r.ticket.title,priority:r.ticket.priority,ticketPath:r.ticket.ticketPath})),blocked:[],completedCount:0,tickets:rows.map(r=>r.ticket)};
}
function snapshot(b:PortfolioSnapshotBoard){fs.writeFileSync(config.snapshotFile,JSON.stringify({schemaVersion:1,asOf:b.asOf,boards:[b]}));}
const good=make('TEST-1'), auto=make('TEST-2',{auto:true}), split=make('TEST-3',{column:'Assistance Required'}), stale=make('TEST-4',{column:'Assistance Required'}), human=make('TEST-5',{acceptance:'- [ ] Owner approval required'}), expired=make('TEST-6',{status:'Ongoing'}), notMerged=make('TEST-7',{merged:false}), noReviewer=make('TEST-8',{reviewSession:false}), secret=make('TEST-9',{summary:'The test fixture contains a fabricated token '+'ghp_'+'a'.repeat(36)+' for redaction only.'}), wrongAgent=make('TEST-10',{provider:'claude-code'}), wrongAssignee=make('TEST-11',{currentAssignee:'codex'}), noCriteria=make('TEST-12',{acceptance:'- [x] Already verified'}), conflict=make('TEST-13');
const rows=[good,auto,split,stale,human,expired,notMerged,noReviewer,secret,wrongAgent,wrongAssignee,noCriteria,conflict],board=boardFor(rows);
const triage=(r:ReturnType<typeof make>,classification:TicketTriage['classification'],isCurrent:boolean):TicketTriage=>({repository:repo,ticketPath:r.ticket.ticketPath,blobSha:isCurrent?r.ticket.blobSha:r.action.blobSha,classification,recommendation:'Fixture technical audit.',checkedAt:timestamp,current:isCurrent,board:boardName,id:r.ticket.id,title:r.ticket.title});
const classifications=[triage(split,'split',true),triage(stale,'agent-ready',false)];
snapshot(board);fs.writeFileSync(path.join(root,'ticket-triage.json'),JSON.stringify({schemaVersion:1,entries:classifications}));
const base={...good,board,triage:classifications};
assert.equal(evaluateJobIntake(base).allowed,true);
assert.equal(evaluateJobIntake({...base,board:{...board,writeEnabled:false}}).allowed,false);
assert.equal(evaluateJobIntake({...base,board:{...board,repoStatus:{...board.repoStatus!,private:false}}}).allowed,false);
assert.equal(evaluateJobIntake({...base,board:{...board,repoStatus:{...board.repoStatus!,openPrsAvailable:false}}}).allowed,false);
assert.equal(evaluateJobIntake({...base,board:{...board,repoStatus:{...board.repoStatus!,openPrs:[{number:2,title:'TEST-1 implementation',draft:false,state:'open',updatedAt:timestamp,url:'https://github.com/'+repo+'/pull/2',author:'agent'}]}}}).allowed,false);
assert.equal(evaluateJobIntake({...base,detail:{...good.detail,markdown:good.detail.markdown+'changed'}}).allowed,false);
assert.equal(evaluateJobIntake({...stale,board,triage:classifications}).allowed,true,'Exact independent assignment merge carries pre-assignment agent-ready audit');
const newer='d'.repeat(40), newerDetail={...stale.detail,revision:newer,key:ticketDetailKey(repo,newer,stale.detail.ticketPath)},newerTicket={...stale.ticket,detailKey:newerDetail.key},newerBoard={...board,revision:newer,tickets:board.tickets!.map(t=>t.id===stale.ticket.id?newerTicket:t)};
assert.equal(evaluateJobIntake({...stale,detail:newerDetail,ticket:newerTicket,board:newerBoard,triage:classifications}).allowed,false,'Stale triage not carried over unrelated later commit');
store.request('comment',boardName,conflict.ticket.title,conflict.detail,{requestId:randomUUID(),value:'Owner note awaiting publication.'});
const first=processJobIntake(config),second=processJobIntake(config);assert.equal(first.errors,0);assert.equal(second.errors,0);assert.equal(first.considered,8);assert.equal(first.queued+second.queued,3);
for(const r of [good,auto,stale]){const job=JSON.parse(fs.readFileSync(path.join(config.jobDirectory,'job-'+r.action.id+'.json'),'utf8')) as ExecutionJobSpec;assert.equal(job.id,r.action.id);assert.equal(job.state,'queued');assert.equal(job.provider,'devin-cli');assert.equal(job.model,'swe-2-1-medium');assert.equal(job.requiresLiveFreeEntitlement,true);assert.equal(job.blobSha,r.detail.blobSha);assert.equal(job.revision,r.detail.revision);assert.equal(job.sourceMarkdown,r.detail.markdown);assert.deepEqual(job.acceptanceCriteria,['Regression unit tests pass']);assert.equal(job.assignment.reviewSessionId,r.review.reviewSessionId);}
for(const r of [split,human,expired,noReviewer,secret,wrongAgent,wrongAssignee,noCriteria,conflict])assert.equal(JSON.parse(fs.readFileSync(path.join(config.jobDirectory,'deferred-'+r.action.id+'.json'),'utf8')).state,'deferred');
assert.equal(fs.existsSync(path.join(config.jobDirectory,'job-'+notMerged.action.id+'.json')),false);
const pathGood=path.join(config.jobDirectory,'job-'+good.action.id+'.json'),untouched=fs.readFileSync(pathGood,'utf8');const third=processJobIntake(config);assert.equal(third.queued,0);assert.equal(fs.readFileSync(pathGood,'utf8'),untouched);assert.equal(third.alreadyQueued,3);
assert.equal(fs.readdirSync(config.jobDirectory).filter(n=>n.startsWith('job-')).length,3);
console.log('Job intake: verified merged/manual and Auto, exact blob, deferred gates, stale triage, conflicts, bounded processing and immutable reuse passed. Fixture: '+root);
