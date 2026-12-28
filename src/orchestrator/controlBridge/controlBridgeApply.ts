import * as fs from 'fs';
import * as path from 'path';
import { absolute, bridgeAgents, directory, exactObject, immutableWrite, isPositiveInt, isRepo, isSha, safeTicketLabel, listIds, loadConfig, MAX_COMMAND_BYTES, MAX_RESULT_BYTES, parseJson, secureRead, validateCommand, verifyEnvelope, verifyResult, BridgeResult, VerifiedCommand } from './controlBridge';
import { readPortfolioSnapshot, PORTFOLIO_SNAPSHOT_MAX_BYTES, PortfolioSnapshotBoard } from '../dashboard/portfolioSnapshot';
import { hasTicketDetail, readTicketDetail, ticketDetailKey } from '../dashboard/ticketDetails';
import { readTicketTriage } from '../dashboard/ticketTriage';
import { TicketActionStore } from '../dashboard/ticketActions';
import { TicketPublishQueue } from '../dashboard/ticketPublisher';

export interface ApplyConfig {
 spoolDir:string;resultDir:string;spoolOwnerUid:number;actorIds:number[];repositories:string[];snapshotFile:string;inboxRoot:string;publishQueue:string;publishResults:string;maxSnapshotAgeMinutes:number;
}
export function applyConfig(input:unknown):ApplyConfig{
 const v=exactObject(input,['spoolDir','resultDir','spoolOwnerUid','actorIds','repositories','snapshotFile','inboxRoot','publishQueue','publishResults','maxSnapshotAgeMinutes']);
 if(typeof v.spoolOwnerUid!=='number'||!Number.isSafeInteger(v.spoolOwnerUid)||v.spoolOwnerUid<0||!Array.isArray(v.actorIds)||!v.actorIds.length||v.actorIds.length>12||!v.actorIds.every(isPositiveInt)||!Array.isArray(v.repositories)||v.repositories.length>50||!v.repositories.every(isRepo)||!isPositiveInt(v.maxSnapshotAgeMinutes)||v.maxSnapshotAgeMinutes>120)throw Error('invalid-apply-config');
 const fields=['spoolDir','resultDir','snapshotFile','inboxRoot','publishQueue','publishResults'] as const;
 const paths=Object.fromEntries(fields.map(k=>[k,absolute(v[k])])) as Pick<ApplyConfig,typeof fields[number]>;
 if(new Set(Object.values(paths)).size!==fields.length)throw Error('invalid-spool-layout');
 return {...paths,spoolOwnerUid:v.spoolOwnerUid,actorIds:v.actorIds,repositories:v.repositories,maxSnapshotAgeMinutes:v.maxSnapshotAgeMinutes};
}
const complete=(t:{column:string;status:string})=>['completed','done','closed','resolved'].some(s=>t.column.toLowerCase()===s||t.status.toLowerCase()===s);
const privateBoard=(board:PortfolioSnapshotBoard,config:ApplyConfig)=>!!board.repository&&config.repositories.includes(board.repository)&&board.repoStatus?.private===true;
function freshBoard(board:PortfolioSnapshotBoard,config:ApplyConfig,now:number):boolean{const time=Date.parse(board.asOf);return Number.isFinite(time)&&time<=now+120000&&now-time<=config.maxSnapshotAgeMinutes*60000;}
const actionState=(state:string):BridgeResult['state']=>{
 if(['accepted','awaiting-orchestration','queued','published','failed','pending','routed','selected','needs-decision','waiting','blocked','merged','review-approved'].includes(state))return state as BridgeResult['state'];
 // Only a fixed non-sensitive vocabulary can leave the VM; unknown review states are not guessed.
 return 'pending';
};
export function applyCommand(e:VerifiedCommand,config:ApplyConfig,now=Date.now()):BridgeResult{
 const command=e.command,resultBase={version:1 as const,id:command.id,action:command.action,commandDigest:e.commandDigest,processedAt:new Date(now).toISOString()};
 const result=(state:BridgeResult['state'],code:BridgeResult['code'],extra:Partial<BridgeResult>={}):BridgeResult=>({...resultBase,state,code,...extra});
 if(!config.actorIds.includes(e.actorId))return result('rejected','scope-denied');
 try{validateCommand(command,command.id,now)}catch{return result('expired','expired')}
 try{
  // Reject unsafe file permissions before the snapshot reader or detail lookup touches shared data.
  secureRead(config.snapshotFile,PORTFOLIO_SNAPSHOT_MAX_BYTES);
  const boards=readPortfolioSnapshot(config.snapshotFile).filter(b=>privateBoard(b,config));
  if(command.action==='status')return result('ok','status',{boards:boards.length,ready:boards.reduce((n,b)=>n+b.ready.length,0),blocked:boards.reduce((n,b)=>n+b.blocked.length,0)});
  if(command.action==='find-ticket'){
   const eligible=boards.filter(b=>b.repository===command.repository);
   if(!eligible.length)return result('rejected','scope-denied');
   if(eligible.length!==1)return result('rejected','ambiguous-ticket');
   const board=eligible[0];
   if(board.mode!=='tickets')return result('not-found','not-found');
   if(!freshBoard(board,config,now)||!Array.isArray(board.tickets))return result('rejected','stale-ticket');
   const matches=board.tickets.filter(t=>t.id===command.ticketId);
   if(!matches.length)return result('not-found','not-found');
   if(matches.length!==1)return result('rejected','ambiguous-ticket');
   const ticket=matches[0];
   // A lookup never reads the Markdown body. Check only snapshot identity and the cached detail file's presence.
   const pair=typeof ticket.detailKey==='string'&&/^[a-f0-9]{64}$/.test(ticket.detailKey)&&isSha(ticket.blobSha)&&typeof board.revision==='string'&&typeof board.ticketRoot==='string'&&ticketDetailKey(command.repository,board.revision,board.ticketRoot+'/'+ticket.ticketPath)===ticket.detailKey&&hasTicketDetail(config.snapshotFile,ticket.detailKey);
   if(board.writeEnabled&&!pair)return result('rejected','stale-ticket');
   let triage: 'agent-ready'|'split'|'human-gate'|null=null;
   try{
    secureRead(path.join(path.dirname(config.snapshotFile),'ticket-triage.json'),256*1024);
    const entries=readTicketTriage(config.snapshotFile).filter(t=>t.repository===command.repository&&t.id===command.ticketId&&t.ticketPath===ticket.ticketPath&&t.blobSha===ticket.blobSha&&t.detailKey===ticket.detailKey&&t.current);
    if(pair&&entries.length===1&&Date.parse(entries[0].checkedAt)<=now+120000)triage=entries[0].classification;
   }catch{/* absent or untrusted triage metadata is simply unknown */}
   return result('ok','find-ticket',{ticket:{repository:command.repository,ticketId:command.ticketId,column:safeTicketLabel(ticket.column)?ticket.column:null,assignee:safeTicketLabel(ticket.assignee)?ticket.assignee:null,detailKey:pair?ticket.detailKey!:null,blobSha:pair?ticket.blobSha!:null,writeEnabled:board.writeEnabled,triage}});
  }
  const publisher=new TicketPublishQueue(config.publishQueue,config.publishResults);
  const actions=new TicketActionStore(config.inboxRoot,publisher);
  if(command.action==='action-status'){
   const action=actions.all().find(a=>a.id===command.actionId&&boards.some(b=>b.repository===a.repository));
   if(!action)return result('not-found','not-found');
   const agent=action.kind==='assign'&&typeof (action.route?.agent||action.value)==='string'&&(bridgeAgents as readonly string[]).includes(action.route?.agent||action.value)?action.route?.agent||action.value:null;
   return result(actionState(action.state),'action-status',agent?{agent}:{});
  }
  const eligible=boards.filter(b=>b.repository===command.repository&&b.mode==='tickets'&&b.writeEnabled===true);
  if(eligible.length!==1)return result('rejected','scope-denied');
  const board=eligible[0];
  if(!freshBoard(board,config,now))return result('rejected','stale-ticket');
  const ticket=board.tickets?.find(t=>t.detailKey===command.detailKey&&t.blobSha===command.blobSha);
  if(!ticket)return result('rejected','stale-ticket');
  if(command.action==='assign'&&complete(ticket))return result('rejected','completed-ticket');
  const detail=readTicketDetail(config.snapshotFile,command.detailKey);
  if(detail.board!==board.board||detail.detail.repository!==command.repository||detail.detail.blobSha!==command.blobSha||detail.ticket.blobSha!==command.blobSha||detail.detail.ticketPath!==(board.ticketRoot||'')+'/'+ticket.ticketPath)return result('rejected','stale-ticket');
  if(command.action==='assign'&&complete(detail.ticket))return result('rejected','completed-ticket');
  // Re-check private/write scope after reading the detail, whose own reader may have loaded a newer snapshot.
  const current=readPortfolioSnapshot(config.snapshotFile).filter(b=>privateBoard(b,config)&&b.repository===command.repository&&b.mode==='tickets'&&b.writeEnabled===true&&b.tickets?.some(t=>t.detailKey===command.detailKey&&t.blobSha===command.blobSha));
  if(current.length!==1)return result('rejected','scope-denied');
  // Existing store binds the request ID, exact ticket, kind, value and blob and queues PR-based publication.
  // Auto is only an orchestration request; this worker never starts an agent or merges anything.
  if(publisher.status(command.id)&&!actions.list().some(a=>a.id===command.id))return result('rejected','request-rejected');
  actions.request(command.action,detail.board,detail.ticket.title,detail.detail,{requestId:command.id,value:command.value});
  return result(command.action==='assign'&&command.value==='auto'?'awaiting-orchestration':'queued',command.action==='assign'?'assignment-request':'comment-request');
 }catch{return result('rejected','request-rejected')}
}
export function applyOnce(config:ApplyConfig,now=Date.now()):{processed:number;skipped:number;rejected:number}{
 const uid=process.getuid?.();
 directory(config.spoolDir,config.spoolOwnerUid);directory(config.resultDir,uid);
 if(process.platform!=='win32'&&uid===config.spoolOwnerUid)throw Error('worker-identities-must-be-separated');
 const counts={processed:0,skipped:0,rejected:0};
 for(const id of listIds(config.spoolDir)){
  try{
   const e=verifyEnvelope(parseJson(secureRead(path.join(config.spoolDir,id+'.json'),MAX_COMMAND_BYTES*2,config.spoolOwnerUid),MAX_COMMAND_BYTES*2),id);
   if(!config.actorIds.includes(e.actorId))throw Error('invalid-actor');
   const target=path.join(config.resultDir,id+'.json');
   if(fs.existsSync(target)){
    verifyResult(parseJson(secureRead(target,MAX_RESULT_BYTES,uid),MAX_RESULT_BYTES),e);counts.skipped++;continue;
   }
   const response=verifyResult(applyCommand(e,config,now),e);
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
