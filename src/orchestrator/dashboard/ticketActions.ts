import * as fs from 'fs';
import * as path from 'path';
import { TicketDetail } from './ticketDetails';
import { TicketPublishQueue } from './ticketPublisher';
import {DirectTicketLaneConfig,directLaneMatches,directLaneReceipt,directLaneReconciliation,validateDirectTicketLane,TicketReconciliation} from './directTicketLane';
import type {DirectTicketResult} from './directTicketActions';
export const assignableAgents=['auto','devin-cli','devin-cloud','claude-code','antigravity','codex','orchestrator'] as const;
export type TicketActionKind='comment'|'assign';
export interface AutoRoute {id:string;state:"selected"|"needs-decision";agent:string|null;reason:string;resolvedAt:string;}
export interface TicketAction {id:string;project:string;repository:string;ticketPath:string;blobSha:string;kind:TicketActionKind;value:string;requestedAt:string;/** The ticket executor takes this request itself; nothing is published to the ticket first. */executor?:true;}
type ActionPublication={state:string;url?:string;message?:string;commitSha?:string;repository?:string;committedAt?:string};
export interface TicketActionView extends TicketAction {route?:AutoRoute;publication?:ActionPublication;directReceipt?:DirectTicketResult;reconciliation?:TicketReconciliation;publicationLane?:'direct'|'pull-request'|'reconciliation';state:string;predecessorId?:string;waitingReason?:string;blockedReason?:string;}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const earlierComment=(candidate:TicketAction,action:TicketAction)=>candidate.id!==action.id&&candidate.repository===action.repository&&candidate.ticketPath===action.ticketPath&&candidate.project===action.project&&candidate.kind==='comment'&&action.kind==='assign'&&candidate.blobSha===action.blobSha&&candidate.requestedAt<action.requestedAt;
export class TicketActionStore {
 private readonly directPublisher?:TicketPublishQueue;
 private readonly direct?:DirectTicketLaneConfig;
 private lastRequestedAt=0;
 constructor(private readonly root:string,private readonly publisher?:TicketPublishQueue,direct?:DirectTicketLaneConfig,/** Agents the ticket executor runs for a repository; empty when it does not serve it. */private readonly executorAgents:(repository:string)=>string[]=()=>[]){if(direct){this.direct=validateDirectTicketLane(direct);this.directPublisher=new TicketPublishQueue(this.direct.queue,this.direct.results);}}
 private lane(a:TicketAction){return this.publisher?.status(a.id)?this.publisher:directLaneMatches(this.direct,a)?this.directPublisher:this.publisher;}
 private enqueue(lane:TicketPublishQueue,action:TicketAction,title:string){const job=lane.enqueueMutation(action,title);if(job.id!==action.id||job.project!==action.project||job.repository!==action.repository||job.requestedAt!==action.requestedAt||job.markdown!==''||job.mutation?.kind!==action.kind||job.mutation.ticketPath!==action.ticketPath||job.mutation.blobSha!==action.blobSha||job.mutation.value!==action.value)throw new Error('Queue entry differs from requested ticket action');}
 public predecessor(action:TicketAction,currentBlob:string){const candidates=this.list().filter(a=>earlierComment(a,action)).filter(a=>{const r=directLaneReceipt(this.direct,a);return r?.state==='committed'&&r.beforeBlobSha===action.blobSha&&r.afterBlobSha===currentBlob});return candidates.length===1?candidates[0]:undefined;}
 private file(id:string){if(!uuid(id))throw new Error('Invalid request ID');return path.join(this.root,'ticket-action-'+id.toLowerCase()+'.json')}
 public list():TicketAction[]{if(!fs.existsSync(this.root))return [];return fs.readdirSync(this.root,{withFileTypes:true}).filter(e=>e.isFile()&&/^ticket-action-[a-f0-9-]{36}\.json$/i.test(e.name)).map(e=>JSON.parse(fs.readFileSync(path.join(this.root,e.name),'utf8')) as TicketAction)}
 private routeFile(id:string){if(!uuid(id))throw new Error('Invalid auto request ID');return path.join(this.root,'ticket-route-'+id.toLowerCase()+'.json')}
 private getRoute(id:string):AutoRoute|undefined {const file=this.routeFile(id);if(!fs.existsSync(file))return undefined;return JSON.parse(fs.readFileSync(file,'utf8')) as AutoRoute;}
 public resolveAuto(id:string,detail:TicketDetail,title:string,input:any):AutoRoute {
  const action=this.list().find(a=>a.id===id);
  if(!action||action.kind!=='assign'||action.value!=='auto')throw new Error('No matching owner Auto request');
  if(action.repository!==detail.repository||action.ticketPath!==detail.ticketPath||action.blobSha!==detail.blobSha&&!this.predecessor(action,detail.blobSha))throw new Error('Ticket changed after Auto request');
  if(!['selected','needs-decision'].includes(input?.state)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1200)throw new Error('Invalid routing decision');
  const agent=input.state==='selected'?input.agent:null;
  const lane=this.lane(action);
  if(input.state==='selected'&&(!(assignableAgents as readonly string[]).includes(agent)||agent==='auto'||!lane))throw new Error('Invalid selected agent');
  let route:AutoRoute={id,state:input.state,agent,reason:input.reason.trim(),resolvedAt:new Date().toISOString()};
  const previous=this.getRoute(id);
  if(previous){if(previous.state!==route.state||previous.agent!==route.agent||previous.reason!==route.reason)throw new Error('Auto request already resolved');route=previous;}
  else fs.writeFileSync(this.routeFile(id),JSON.stringify(route),{flag:'wx',mode:0o600});
  if(route.state==='selected')this.enqueue(lane!,{...action,value:route.agent!},title);
  return route;
 }
 private project(a:TicketAction):TicketActionView {
  let route:AutoRoute|undefined;
  try{
   route=this.getRoute(a.id);
   const direct=directLaneReceipt(this.direct,a),prior=this.publisher?.status(a.id),directQueued=!prior&&directLaneMatches(this.direct,a)&&this.directPublisher?.status(a.id);
   const reconciliation=directLaneReconciliation(this.direct,a);
   const publication=reconciliation?{state:'reconciled',message:reconciliation.message,commitSha:reconciliation.commitSha,repository:a.repository,committedAt:reconciliation.checkedAt}:direct?{state:direct.state,message:direct.message,commitSha:direct.commitSha,repository:a.repository,committedAt:direct.checkedAt}:prior||(directQueued?{state:'direct-queued'}:undefined);
   return {...a,route,publication,directReceipt:direct,reconciliation,publicationLane:reconciliation?'reconciliation':direct||directQueued?'direct':prior?'pull-request':undefined,state:reconciliation?'reconciled':direct?direct.state:route?route.state==='selected'?(publication?.state||'routed'):route.state:a.executor?'with-dispatcher':a.kind==='assign'&&a.value==='auto'?'awaiting-orchestration':publication?.state||'pending'};
  }catch{
   // Do not turn another action's corrupt receipt into global unavailability or imply successful publication.
   return {...a,route,state:'blocked',blockedReason:'Protected action or route receipt could not be verified. Inspect the exact action before retrying.'};
  }
 }
 private withPredecessorWait(action:TicketActionView,related:TicketActionView[]):TicketActionView {
  if(action.kind!=='assign'||action.value!=='auto'||action.route||action.publication||action.state!=='awaiting-orchestration'||!directLaneMatches(this.direct,action))return action;
  const candidates=related.filter(a=>earlierComment(a,action)&&a.publicationLane==='direct'&&['direct-queued','committed'].includes(a.state)).sort((a,b)=>a.requestedAt.localeCompare(b.requestedAt)||a.id.localeCompare(b.id));
  const predecessor=candidates.find(a=>a.state==='direct-queued')||candidates[candidates.length-1];
  if(!predecessor)return action;
  // A committed predecessor still requires the Auto router to verify the current
  // snapshot. This is a read-only derived wait, not an immutable routing decision.
  return {...action,state:'waiting-for-predecessor',predecessorId:predecessor.id,waitingReason:predecessor.state==='committed'?'Earlier feedback is committed. Waiting for the coordinator to verify the current ticket blob before selecting an agent.':'Waiting for the earlier feedback update to commit before Auto selects an agent.'};
 }
 public all():TicketActionView[]{const rows=this.list().sort((a,b)=>a.requestedAt.localeCompare(b.requestedAt)||a.id.localeCompare(b.id)).map(a=>this.project(a));return rows.map(a=>this.withPredecessorWait(a,rows));}
 public status(id:string):TicketActionView|undefined {
  const file=this.file(id);if(!fs.existsSync(file))return undefined;
  const action=JSON.parse(fs.readFileSync(file,'utf8')) as TicketAction;
  if(action.id!==id.toLowerCase())throw new Error('Action identity mismatch');
  const view=this.project(action);
  if(view.state!=='awaiting-orchestration'||view.route||view.publication)return view;
  return this.withPredecessorWait(view,this.list().filter(a=>earlierComment(a,action)).map(a=>this.project(a)));
 }
 public forTicket(repository:string,ticketPath:string){return this.all().filter(a=>a.repository===repository&&(a.ticketPath===ticketPath||a.reconciliation?.targetPath===ticketPath))}
 public request(kind:TicketActionKind,project:string,title:string,detail:TicketDetail,input:any,internalRequestTime?:number):TicketAction {
   if(!uuid(input?.requestId)||typeof input.value!=='string')throw new Error('Invalid action');const agents=kind==='assign'?this.executorAgents(detail.repository):[],executor=agents.length>0;
   // The older Auto router looks for 'auto'; here the executor chooses.
   const value=executor&&input.value.trim()==='auto'?'orchestrator':input.value.trim();
   if(kind==='comment'&&(!value||value.length>4000))throw new Error('Invalid comment');
   if(kind==='assign'&&!(executor?['orchestrator',...agents]:assignableAgents as readonly string[]).includes(value))throw new Error('Unregistered agent');
   if(!executor&&(kind==='comment'||value!=='auto')&&!this.publisher&&!directLaneMatches(this.direct,{project,repository:detail.repository}))throw new Error('Publisher not available');
   const now=Date.now(),requestTime=internalRequestTime===undefined?Math.max(now,this.lastRequestedAt+1):internalRequestTime;
   if(!Number.isSafeInteger(requestTime)||Math.abs(requestTime-now)>120000)throw new Error('Invalid internal request ordering');
   this.lastRequestedAt=Math.max(this.lastRequestedAt,requestTime);
   const id=input.requestId.toLowerCase();const record:TicketAction={id,project,repository:detail.repository,ticketPath:detail.ticketPath,blobSha:detail.blobSha,kind,value,requestedAt:new Date(requestTime).toISOString(),...(executor?{executor:true as const}:{})};
   fs.mkdirSync(this.root,{recursive:true,mode:0o700});const filename=this.file(id);
   let saved=record;
   if(fs.existsSync(filename)){saved=JSON.parse(fs.readFileSync(filename,'utf8'));if(saved.repository!==record.repository||saved.project!==record.project||saved.ticketPath!==record.ticketPath||saved.kind!==record.kind||saved.value!==record.value||saved.blobSha!==record.blobSha)throw new Error('Request ID reused');}
   else fs.writeFileSync(filename,JSON.stringify(record),{flag:'wx',mode:0o600});
   if(!saved.executor&&(kind==='comment'||value!=='auto'))this.enqueue(this.lane(saved)!,saved,title);
   return saved;
 }
}
