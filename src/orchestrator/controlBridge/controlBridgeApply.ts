import * as fs from 'fs';
import * as path from 'path';
import { absolute, BridgeJob, directory, isAgentName, isPullUrl, isSessionId, isTicketId, MAX_BRIDGE_JOBS, MAX_BRIDGE_SESSIONS, exactObject, immutableWrite, isPositiveInt, isRepo, isSha, safeTicketLabel, listIds, loadConfig, MAX_COMMAND_BYTES, MAX_RESULT_BYTES, parseJson, secureRead, validateCommand, verifyEnvelope, verifyResult, BridgeResult, VerifiedCommand } from './controlBridge';
import { readPortfolioSnapshot, PORTFOLIO_SNAPSHOT_MAX_BYTES, PortfolioSnapshotBoard } from '../dashboard/portfolioSnapshot';
import { hasTicketDetail, readTicketDetail, ticketDetailKey } from '../dashboard/ticketDetails';
import { readTicketTriage } from '../dashboard/ticketTriage';
import { executorRunning, readExecutorAgents, findTicketExecution, listTicketExecutions, TicketExecutionStatus } from '../dashboard/ticketExecutions';
import { assignableAgents, TicketActionStore } from '../dashboard/ticketActions';
import { TicketPublishQueue } from '../dashboard/ticketPublisher';
import { DirectTicketLaneConfig, validateDirectTicketLane, assertSeparateDirectLane, directLaneMatches } from '../dashboard/directTicketLane';

export interface ApplyConfig {
 spoolDir:string;resultDir:string;spoolOwnerUid:number;actorIds:number[];repositories:string[];snapshotFile:string;inboxRoot:string;publishQueue:string;publishResults:string;maxSnapshotAgeMinutes:number;directLane?:DirectTicketLaneConfig;
 /** The ticket executor's job directory. With it, assignments go straight to the executor. */
 executorJobs?:string;
}
export function applyConfig(input:unknown):ApplyConfig{
 const keys=['spoolDir','resultDir','spoolOwnerUid','actorIds','repositories','snapshotFile','inboxRoot','publishQueue','publishResults','maxSnapshotAgeMinutes'];
 const v=exactObject(input,[...keys,...['directLane','executorJobs'].filter(k=>!!input&&typeof input==='object'&&Object.prototype.hasOwnProperty.call(input,k))]);
 if(typeof v.spoolOwnerUid!=='number'||!Number.isSafeInteger(v.spoolOwnerUid)||v.spoolOwnerUid<0||!Array.isArray(v.actorIds)||!v.actorIds.length||v.actorIds.length>12||!v.actorIds.every(isPositiveInt)||!Array.isArray(v.repositories)||v.repositories.length>50||!v.repositories.every(isRepo)||!isPositiveInt(v.maxSnapshotAgeMinutes)||v.maxSnapshotAgeMinutes>120)throw Error('invalid-apply-config');
 const fields=['spoolDir','resultDir','snapshotFile','inboxRoot','publishQueue','publishResults'] as const;
 const paths=Object.fromEntries(fields.map(k=>[k,absolute(v[k])])) as Pick<ApplyConfig,typeof fields[number]>;
 if(new Set(Object.values(paths)).size!==fields.length)throw Error('invalid-spool-layout');
 const executorJobs=v.executorJobs===undefined?undefined:absolute(v.executorJobs);
 if(executorJobs&&Object.values(paths).includes(executorJobs))throw Error('invalid-spool-layout');
 const directLane=v.directLane===undefined?undefined:validateDirectTicketLane(v.directLane as DirectTicketLaneConfig);
 assertSeparateDirectLane(directLane,Object.values(paths));
 if(directLane?.projects.some(p=>!(v.repositories as string[]).includes(p.repository)))throw Error('direct-lane-outside-repositories');
 return {...paths,spoolOwnerUid:v.spoolOwnerUid,actorIds:v.actorIds,repositories:v.repositories,maxSnapshotAgeMinutes:v.maxSnapshotAgeMinutes,directLane,executorJobs};
}
const complete=(t:{column:string;status:string})=>['completed','done','closed','resolved'].some(s=>t.column.toLowerCase()===s||t.status.toLowerCase()===s);
const privateBoard=(board:PortfolioSnapshotBoard,config:ApplyConfig)=>!!board.repository&&config.repositories.includes(board.repository)&&board.repoStatus?.private===true;
function freshBoard(board:PortfolioSnapshotBoard,config:ApplyConfig,now:number):boolean{const time=Date.parse(board.asOf);return Number.isFinite(time)&&time<=now+120000&&now-time<=config.maxSnapshotAgeMinutes*60000;}
const actionState=(state:string):BridgeResult['state']=>{
 if(['accepted','awaiting-orchestration','queued','published','failed','pending','routed','selected','needs-decision','waiting','blocked','merged','review-approved','direct-queued','waiting-for-predecessor','committed','reconciled','with-dispatcher'].includes(state))return state as BridgeResult['state'];
 // Only a fixed non-sensitive vocabulary can leave the VM; unknown review states are not guessed.
 return 'pending';
};
/** Fixed fields only. What an agent wrote stays on the server. */
function bridgeJob(row:TicketExecutionStatus,sessions=MAX_BRIDGE_SESSIONS):BridgeJob{
 const repository=row.repository;
 return {state:row.state,waitReason:row.waitReason,retryAt:row.retryAt,recommendedAgent:row.waitReason&&isAgentName(row.recommendedProvider)?row.recommendedProvider:null,active:row.active,updatedAt:row.updatedAt,provider:isAgentName(row.provider)?row.provider:null,hasQuestion:!!row.question,testsPassed:row.tests?.passed??null,reviewApproved:row.review?.approved??null,
  prUrl:isPullUrl(row.prUrl)&&row.prUrl.toLowerCase().startsWith('https://github.com/'+repository.toLowerCase()+'/pull/')?row.prUrl:null,
  sessions:row.sessions.slice(-sessions).filter(s=>isAgentName(s.provider)).map(s=>({role:s.role as 'implementation'|'review',provider:s.provider,sessionId:isSessionId(s.sessionId)?s.sessionId:null,state:s.state,active:s.active}))};
}
export function applyCommand(e:VerifiedCommand,config:ApplyConfig,now=Date.now(),internalRequestTime?:number):BridgeResult{
 const command=e.command,resultBase={version:1 as const,id:command.id,action:command.action,commandDigest:e.commandDigest,processedAt:new Date(now).toISOString()};
 const result=(state:BridgeResult['state'],code:BridgeResult['code'],extra:Partial<BridgeResult>={}):BridgeResult=>({...resultBase,state,code,...extra});
 if(!config.actorIds.includes(e.actorId))return result('rejected','scope-denied');
 try{validateCommand(command,command.id,now)}catch{return result('expired','expired')}
 try{
  // Reject unsafe file permissions before the snapshot reader or detail lookup touches shared data.
  secureRead(config.snapshotFile,PORTFOLIO_SNAPSHOT_MAX_BYTES);
  const boards=readPortfolioSnapshot(config.snapshotFile).filter(b=>privateBoard(b,config));
  if(command.action==='status')return result('ok','status',{boards:boards.length,ready:boards.reduce((n,b)=>n+b.ready.length,0),blocked:boards.reduce((n,b)=>n+b.blocked.length,0)});
  if(command.action==='jobs'){
   if(!config.executorJobs)return result('rejected','executor-unavailable');
   const known=listTicketExecutions(config.executorJobs,now).filter(r=>boards.some(b=>b.repository!.toLowerCase()===r.repository.toLowerCase())&&isTicketId(r.ticketId)&&isAgentName(r.requestedAgent));
   return result('ok','jobs',{dispatcherRunning:executorRunning(config.executorJobs),jobs:known.slice(0,MAX_BRIDGE_JOBS).map(r=>({repository:r.repository,ticketId:r.ticketId,agent:r.requestedAgent,job:bridgeJob(r,1)})),moreJobs:Math.max(0,known.length-MAX_BRIDGE_JOBS)});
  }
  const agentsFor=(repository:string)=>readExecutorAgents(config.executorJobs,repository);
  let located:{detailKey:string;blobSha:string}|undefined;
  if(command.action==='find-ticket'||command.action==='start'){
   const eligible=boards.filter(b=>b.repository===command.repository);
   if(!eligible.length)return result('rejected','scope-denied');
   if(eligible.length!==1)return result('rejected','ambiguous-ticket');
   const board=eligible[0];
   if(board.mode!=='tickets')return result('not-found','not-found');
   if(!freshBoard(board,config,now)||!Array.isArray(board.tickets))return result('rejected','stale-ticket');
   // The file name tells two tickets with the same ID apart.
   const byId=board.tickets.filter(t=>t.id===command.ticketId),matches=byId.length?byId:board.tickets.filter(t=>path.posix.basename(t.ticketPath,'.md')===command.ticketId);
   if(!matches.length)return result('not-found','not-found');
   if(matches.length!==1)return result('rejected','ambiguous-ticket');
   const ticket=matches[0];
   // A lookup never reads the Markdown body. Check only snapshot identity and the cached detail file's presence.
   const pair=typeof ticket.detailKey==='string'&&/^[a-f0-9]{64}$/.test(ticket.detailKey)&&isSha(ticket.blobSha)&&typeof board.revision==='string'&&typeof board.ticketRoot==='string'&&ticketDetailKey(command.repository,board.revision,board.ticketRoot+'/'+ticket.ticketPath)===ticket.detailKey&&hasTicketDetail(config.snapshotFile,ticket.detailKey);
   if(board.writeEnabled&&!pair)return result('rejected','stale-ticket');
   if(command.action==='start'){
    const agents=agentsFor(command.repository);
    if(!board.writeEnabled||!pair)return result('rejected','scope-denied');
    if(command.agent!=='auto'&&!agents.includes(command.agent)||!agents.length)return result('rejected','agent-unavailable',{agents});
    located={detailKey:ticket.detailKey!,blobSha:ticket.blobSha!};
   }else{
   let triage: 'agent-ready'|'split'|'human-gate'|null=null;
   try{
    secureRead(path.join(path.dirname(config.snapshotFile),'ticket-triage.json'),256*1024);
    const entries=readTicketTriage(config.snapshotFile).filter(t=>t.repository===command.repository&&t.id===ticket.id&&t.ticketPath===ticket.ticketPath&&t.blobSha===ticket.blobSha&&t.detailKey===ticket.detailKey&&t.current);
    if(pair&&entries.length===1&&Date.parse(entries[0].checkedAt)<=now+120000)triage=entries[0].classification;
   }catch{/* absent or untrusted triage metadata is simply unknown */}
   return result('ok','find-ticket',{ticket:{repository:command.repository,ticketId:command.ticketId,column:safeTicketLabel(ticket.column)?ticket.column:null,assignee:safeTicketLabel(ticket.assignee)?ticket.assignee:null,detailKey:pair?ticket.detailKey!:null,blobSha:pair?ticket.blobSha!:null,writeEnabled:board.writeEnabled,triage},...(agentsFor(command.repository).length?{agents:agentsFor(command.repository)}:{})});
   }
  }
  const publisher=new TicketPublishQueue(config.publishQueue,config.publishResults);
  const actions=new TicketActionStore(config.inboxRoot,publisher,config.directLane,agentsFor);
  if(command.action==='action-status'){
   const action=actions.status(command.actionId);
   if(!action||!boards.some(b=>b.repository===action.repository))return result('not-found','not-found');
   const chosen=action.reconciliation?.agent||action.route?.agent||(action.value==='orchestrator'?'auto':action.value),agent=action.kind==='assign'&&isAgentName(chosen)?chosen:null;
   const row=action.executor&&config.executorJobs?findTicketExecution(config.executorJobs,action.id,now):undefined;
   const job=row&&row.repository.toLowerCase()===action.repository.toLowerCase()?bridgeJob(row):undefined;
   return result(actionState(action.state),'action-status',{...(agent?{agent}:{}),...(job?{job}:{}),...(action.executor&&config.executorJobs?{dispatcherRunning:executorRunning(config.executorJobs)}:{})});
  }
  const target=command.action==='start'?{kind:'assign' as const,value:command.agent,...located!}:{kind:command.action,value:command.value,detailKey:command.detailKey,blobSha:command.blobSha};
  const executorAgents=agentsFor(command.repository),toExecutor=target.kind==='assign'&&executorAgents.length>0;
  if(target.kind==='assign'&&!(toExecutor?['auto',...executorAgents]:assignableAgents as readonly string[]).includes(target.value))return result('rejected','agent-unavailable',{agents:executorAgents});
  const eligible=boards.filter(b=>b.repository===command.repository&&b.mode==='tickets'&&b.writeEnabled===true);
  if(eligible.length!==1)return result('rejected','scope-denied');
  const board=eligible[0];
  if(!freshBoard(board,config,now))return result('rejected','stale-ticket');
  const ticket=board.tickets?.find(t=>t.detailKey===target.detailKey&&t.blobSha===target.blobSha);
  if(!ticket)return result('rejected','stale-ticket');
  if(target.kind==='assign'&&complete(ticket))return result('rejected','completed-ticket');
  const detail=readTicketDetail(config.snapshotFile,target.detailKey);
  if(detail.board!==board.board||detail.detail.repository!==command.repository||detail.detail.blobSha!==target.blobSha||detail.ticket.blobSha!==target.blobSha||detail.detail.ticketPath!==(board.ticketRoot||'')+'/'+ticket.ticketPath)return result('rejected','stale-ticket');
  if(target.kind==='assign'&&complete(detail.ticket))return result('rejected','completed-ticket');
  // Re-check private/write scope after reading the detail, whose own reader may have loaded a newer snapshot.
  const current=readPortfolioSnapshot(config.snapshotFile).filter(b=>privateBoard(b,config)&&b.repository===command.repository&&b.mode==='tickets'&&b.writeEnabled===true&&b.tickets?.some(t=>t.detailKey===target.detailKey&&t.blobSha===target.blobSha));
  if(current.length!==1)return result('rejected','scope-denied');
  // Existing store binds the request ID, exact ticket, kind, value and blob and queues PR-based publication.
  // Auto is only an orchestration request; this worker never starts an agent or merges anything.
  const priorLegacy=publisher.status(command.id),direct=directLaneMatches(config.directLane,{project:detail.board,repository:detail.detail.repository})&&!priorLegacy;
  const priorDirect=direct&&new TicketPublishQueue(config.directLane!.queue,config.directLane!.results).status(command.id);
  if((priorLegacy||priorDirect)&&!actions.list().some(a=>a.id===command.id))return result('rejected','request-rejected');
  const saved=actions.request(target.kind,detail.board,detail.ticket.title,detail.detail,{requestId:command.id,value:target.value},internalRequestTime);
  // The exact action is durable at this point. Do not let a global receipt scan or
  // a transient status read turn this accepted request into an immutable rejection.
  const fallback=toExecutor?'with-dispatcher':target.kind==='assign'&&target.value==='auto'?'awaiting-orchestration':direct?'direct-queued':'queued';
  let accepted:BridgeResult['state']=fallback;
  try{const own=actions.status(saved.id);if(own&&own.state!=='unknown')accepted=actionState(own.state)}catch{/* exact queue acknowledgement remains authoritative */}
  return result(accepted,command.action==='start'?'start-request':target.kind==='assign'?'assignment-request':'comment-request',target.kind==='assign'?{agent:target.value}:{});
 }catch{return result('rejected','request-rejected')}
}
export function applyOnce(config:ApplyConfig,now=Date.now()):{processed:number;skipped:number;rejected:number}{
 const uid=process.getuid?.();
 directory(config.spoolDir,config.spoolOwnerUid);directory(config.resultDir,uid);
 if(process.platform!=='win32'&&uid===config.spoolOwnerUid)throw Error('worker-identities-must-be-separated');
 const counts={processed:0,skipped:0,rejected:0},commands:VerifiedCommand[]=[];
 for(const id of listIds(config.spoolDir)){
  try{
   const e=verifyEnvelope(parseJson(secureRead(path.join(config.spoolDir,id+'.json'),MAX_COMMAND_BYTES*2,config.spoolOwnerUid),MAX_COMMAND_BYTES*2),id);
   if(!config.actorIds.includes(e.actorId))throw Error('invalid-actor');
   commands.push(e);
  }catch{counts.rejected++}
 }
 // Issue sequence, not random UUID lexical order, preserves the owner's earlier
 // feedback before a later Auto request even when both arrive in one poll.
 commands.sort((a,b)=>a.issueNumber-b.issueNumber||a.issueId-b.issueId);
 let lastRequestTime=0;
 for(const e of commands){
  try{
   const id=e.command.id;
   const target=path.join(config.resultDir,id+'.json');
   if(fs.existsSync(target)){
    verifyResult(parseJson(secureRead(target,MAX_RESULT_BYTES,uid),MAX_RESULT_BYTES),e);counts.skipped++;continue;
   }
   const requestTime=Math.max(Date.now(),lastRequestTime+1);lastRequestTime=requestTime;
   const response=verifyResult(applyCommand(e,config,now,requestTime),e);
   if(immutableWrite(config.resultDir,id+'.json',response))counts.processed++;else counts.skipped++;
  }catch{counts.rejected++}
 }
 return counts;
}
export function runApplyCLI(){
 if(process.argv.length!==3)throw Error('usage: controlBridgeApply <absolute-config-path>');
 if(['GITHUB_TOKEN','GH_TOKEN','GITHUB_PAT','GITHUB_API_TOKEN'].some(key=>!!process.env[key]))throw Error('apply-worker-must-not-have-github-credentials');
 const config=applyConfig(loadConfig(process.argv[2]));console.log(JSON.stringify(applyOnce(config)));
}
