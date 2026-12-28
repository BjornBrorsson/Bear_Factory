import * as fs from 'fs';
import * as path from 'path';
import { TicketDetail } from './ticketDetails';
import { TicketPublishQueue } from './ticketPublisher';
export const assignableAgents=['auto','devin-cli','devin-cloud','claude-code','antigravity','codex','orchestrator'] as const;
export type TicketActionKind='comment'|'assign';
export interface AutoRoute {id:string;state:"selected"|"needs-decision";agent:string|null;reason:string;resolvedAt:string;}
export interface TicketAction {id:string;project:string;repository:string;ticketPath:string;blobSha:string;kind:TicketActionKind;value:string;requestedAt:string;}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
export class TicketActionStore {
 constructor(private readonly root:string,private readonly publisher?:TicketPublishQueue){}
 private file(id:string){if(!uuid(id))throw new Error('Invalid request ID');return path.join(this.root,'ticket-action-'+id.toLowerCase()+'.json')}
 public list():TicketAction[]{if(!fs.existsSync(this.root))return [];return fs.readdirSync(this.root,{withFileTypes:true}).filter(e=>e.isFile()&&/^ticket-action-[a-f0-9-]{36}\.json$/i.test(e.name)).map(e=>JSON.parse(fs.readFileSync(path.join(this.root,e.name),'utf8')) as TicketAction)}
 private routeFile(id:string){if(!uuid(id))throw new Error('Invalid auto request ID');return path.join(this.root,'ticket-route-'+id.toLowerCase()+'.json')}
 private getRoute(id:string):AutoRoute|undefined {const file=this.routeFile(id);if(!fs.existsSync(file))return undefined;return JSON.parse(fs.readFileSync(file,'utf8')) as AutoRoute;}
 public resolveAuto(id:string,detail:TicketDetail,title:string,input:any):AutoRoute {
  const action=this.list().find(a=>a.id===id);
  if(!action||action.kind!=='assign'||action.value!=='auto')throw new Error('No matching owner Auto request');
  if(action.repository!==detail.repository||action.ticketPath!==detail.ticketPath||action.blobSha!==detail.blobSha)throw new Error('Ticket changed after Auto request');
  if(!['selected','needs-decision'].includes(input?.state)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1200)throw new Error('Invalid routing decision');
  const agent=input.state==='selected'?input.agent:null;
  if(input.state==='selected'&&(!(assignableAgents as readonly string[]).includes(agent)||agent==='auto'||!this.publisher))throw new Error('Invalid selected agent');
  let route:AutoRoute={id,state:input.state,agent,reason:input.reason.trim(),resolvedAt:new Date().toISOString()};
  const previous=this.getRoute(id);
  if(previous){if(previous.state!==route.state||previous.agent!==route.agent||previous.reason!==route.reason)throw new Error('Auto request already resolved');route=previous;}
  else fs.writeFileSync(this.routeFile(id),JSON.stringify(route),{flag:'wx',mode:0o600});
  if(route.state==='selected')this.publisher!.enqueueMutation({...action,value:route.agent!},title);
  return route;
 }
 public all(){return this.list().sort((a,b)=>a.requestedAt.localeCompare(b.requestedAt)).map(a=>{const route=this.getRoute(a.id),publication=this.publisher?.status(a.id);return {...a,route,publication,state:route?route.state==='selected'?(publication?.state||'routed'):route.state:a.kind==='assign'&&a.value==='auto'?'awaiting-orchestration':publication?.state||'pending'}})}
 public forTicket(repository:string,ticketPath:string){return this.all().filter(a=>a.repository===repository&&a.ticketPath===ticketPath)}
 public request(kind:TicketActionKind,project:string,title:string,detail:TicketDetail,input:any):TicketAction {
   if(!uuid(input?.requestId)||typeof input.value!=='string')throw new Error('Invalid action');const value=input.value.trim();
   if(kind==='comment'&&(!value||value.length>4000))throw new Error('Invalid comment');
   if(kind==='assign'&&!(assignableAgents as readonly string[]).includes(value))throw new Error('Unregistered agent');
   if((kind==='comment'||value!=='auto')&&!this.publisher)throw new Error('Publisher not available');
   const id=input.requestId.toLowerCase();const record:TicketAction={id,project,repository:detail.repository,ticketPath:detail.ticketPath,blobSha:detail.blobSha,kind,value,requestedAt:new Date().toISOString()};
   fs.mkdirSync(this.root,{recursive:true,mode:0o700});const filename=this.file(id);
   let saved=record;
   if(fs.existsSync(filename)){saved=JSON.parse(fs.readFileSync(filename,'utf8'));if(saved.repository!==record.repository||saved.ticketPath!==record.ticketPath||saved.kind!==record.kind||saved.value!==record.value||saved.blobSha!==record.blobSha)throw new Error('Request ID reused');}
   else fs.writeFileSync(filename,JSON.stringify(record),{flag:'wx',mode:0o600});
   if(kind==='comment'||value!=='auto')this.publisher!.enqueueMutation(saved,title);
   return saved;
 }
}