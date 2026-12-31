import { parsePortfolioSnapshot, PORTFOLIO_SNAPSHOT_MAX_BYTES } from '../../src/orchestrator/dashboard/portfolioSnapshot';
import type { PortfolioSnapshotBoard } from '../../src/orchestrator/dashboard/portfolioSnapshot';
import { parseProviderCapacity } from '../../src/orchestrator/dashboard/providerCapacity';
import { parseSessionObservations } from '../../src/orchestrator/dashboard/sessionObservations';
import { writeStartRequest } from '../../src/orchestrator/executor/startRequests';
import { projectJobs } from './jobView';
import type { RemoteConfig, Project, Source } from './config';
import { validAlias, validTicket } from './config';
import { readOnlyProtectedJson } from './safeInputs';

export type Route = {kind:'status'}|{kind:'ticket';project:string;id:string}|{kind:'capacity'}|{kind:'sessions'}|{kind:'jobs'};
export interface ReadResult { status:200|202|400|404|409|503; body:Record<string,unknown> }
const no=(status:400|404|409|503,error:string):ReadResult=>({status,body:{schemaVersion:1,dispatchable:false,error}});
const ok=(body:Record<string,unknown>):ReadResult=>({status:200,body:{schemaVersion:1,dispatchable:false,...body}});
/** Path of the one route that starts work: POST /v1/projects/{alias}/tickets/{id}/start */
export function startRouteFor(url:string):{project:string;id:string}|null {
  const m=/^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)\/start$/.exec(url);
  return m&&validAlias(m[1])&&validTicket(m[2])?{project:m[1],id:m[2]}:null;
}
export function routeFor(url:string):Route|null {
  if(url==='/v1/status')return {kind:'status'};
  if(url==='/v1/capacity')return {kind:'capacity'};
  if(url==='/v1/sessions')return {kind:'sessions'};
  if(url==='/v1/jobs')return {kind:'jobs'};
  const m=/^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)$/.exec(url);
  return m&&validAlias(m[1])&&validTicket(m[2])?{kind:'ticket',project:m[1],id:m[2]}:null;
}
const timestamp=(v:string|null|undefined):string|null=>{
  if(!v)return null;const t=Date.parse(v);return Number.isFinite(t)?new Date(t).toISOString():null;
};
const fresh=(v:string|null,source:Source,now:number):boolean=>!!v&&Date.parse(v)<=now&&now-Date.parse(v)<=source.maxAgeSeconds*1000;
const state=(v:string):string|null=>{
  switch(v.trim().toLowerCase()){
    case 'ready':case 'backlog/ready':return 'ready';
    case 'ongoing':case 'in progress':case 'in-progress':return 'in-progress';
    case 'assistance required':case 'needs decision':return 'human-required';
    case 'blocked':return 'blocked';
    case 'completed':case 'done':case 'resolved':case 'closed':return 'completed';
    case 'backlog':return 'backlog';
    case 'in review':case 'review':return 'in-review';
    default:return null;
  }
};
const priority=(v:string):string|null=>['low','normal','medium','high','critical','p0','p1','p2','p3','p4'].includes(v.trim().toLowerCase())?v.trim().toLowerCase():null;
function boardFor(boards:PortfolioSnapshotBoard[],project:Project):PortfolioSnapshotBoard|undefined{
  const matching=boards.filter(b=>b.board===project.board&&b.repository===project.repository);
  if(matching.length!==1)return undefined;
  return matching[0];
}
/** Shared by REST and every MCP tool. Reads never start anything; only start() leaves a request for the executor. */
export class RemoteReadService {
  constructor(private readonly config:RemoteConfig,private readonly readProtectedJson:typeof readOnlyProtectedJson=readOnlyProtectedJson){}
  private boards():PortfolioSnapshotBoard[]{
    const s=this.config.portfolio;if(!s)throw Error('Unavailable');
    return parsePortfolioSnapshot(this.readProtectedJson(s.file,s.publisherUid,PORTFOLIO_SNAPSHOT_MAX_BYTES));
  }
  /** Checks the ticket against current data and asks the executor to start it. The executor makes its own checks again. */
  start(alias:string,id:string,agent:string,now=Date.now()):ReadResult {
    const settings=this.config.start,s=this.config.portfolio,j=this.config.jobs;
    if(!settings||!s||!j)return no(404,'not-configured');
    const project=settings.projects.includes(alias)?this.config.projects.find(p=>p.alias===alias):undefined;
    if(!project)return no(404,'not-found');
    if(!settings.agents.includes(agent))return no(400,'unknown-agent');
    try {
      const b=boardFor(this.boards(),project);
      if(!b||!b.tickets||!fresh(timestamp(b.asOf),s,now))return no(503,'snapshot-unavailable');
      const matches=b.tickets.filter(t=>t.id===id);
      if(matches.length!==1)return matches.length?no(409,'ambiguous-ticket'):no(404,'not-found');
      const t=matches[0];
      if(state(t.column)==='completed'||state(t.status)==='completed')return no(409,'ticket-completed');
      const view=projectJobs(this.readProtectedJson(j.file,j.publisherUid,512*1024),this.config.projects,j.maxAgeSeconds,now);
      if(view.stale)return no(503,'executor-unavailable');
      // A paused job may be handed to another agent. Any other open job already has the ticket.
      const open=(view.jobs as {project:string;ticketId:string|null;state:string|null;jobId:string|null}[]).find(x=>x.project===alias&&x.ticketId===id&&!['completed','failed','blocked','paused'].includes(x.state??''));
      if(open)return {status:409,body:{...no(409,'already-started').body,jobId:open.jobId,state:open.state}};
      const request=writeStartRequest(settings.directory,{repository:project.repository,ticketPath:(b.ticketRoot||'Tickets')+'/'+t.ticketPath,agent});
      return {status:202,body:{schemaVersion:1,accepted:true,requestId:request.id,project:alias,ticketId:id,agent,next:'Follow the ticket in /v1/jobs or factory_jobs. A new job has the request ID as its job ID.'}};
    }catch{return no(503,'start-unavailable');}
  }
  read(route:Route,now=Date.now()):ReadResult {
    try {
      if(route.kind==='status'){
        const s=this.config.portfolio;
        if(!s)return ok({mode:this.config.start?'read-and-start':'read-only',portfolio:{configured:false,available:false,projects:[]},capacityConfigured:!!this.config.capacity,sessionsConfigured:!!this.config.sessionObservations});
        let boards:PortfolioSnapshotBoard[];
        try{boards=this.boards();}catch{return ok({mode:this.config.start?'read-and-start':'read-only',portfolio:{configured:true,available:false,projects:[]},capacityConfigured:!!this.config.capacity,sessionsConfigured:!!this.config.sessionObservations});}
        const projects=this.config.projects.map(project=>{
          const b=boardFor(boards,project);
          if(!b)return {project:project.alias,available:false};
          const asOf=timestamp(b.asOf),current=fresh(asOf,s,now);
          if(!current)return {project:project.alias,available:false,stale:true,asOf};
          const ready=b.mode==='tickets'?b.ready.filter(t=>validTicket(t.id)):[];
          // Only uniquely observed, matching detail rows may surface identifiers.
          const count=(rows:{id:string}[])=>{const counts=new Map<string,number>();for(const t of rows)counts.set(t.id,(counts.get(t.id)??0)+1);return counts;};
          const detailIds=count(b.tickets??[]),readyIds=count(ready);
          const ids=ready.map(t=>t.id).filter(id=>readyIds.get(id)===1&&detailIds.get(id)===1);
          return {project:project.alias,available:true,stale:false,asOf,mode:b.mode,
            ticketCount:b.mode==='tickets'&&b.tickets?b.tickets.length:null,
            readyCount:b.mode==='tickets'?b.ready.length:null,blockedCount:b.mode==='tickets'?b.blocked.length:null,
            completedCount:b.mode==='tickets'?b.completedCount:null,readyTicketIds:ids.slice(0,100),readyIdsTruncated:ids.length>100||ids.length!==b.ready.length,
            openPullRequestCount:b.repoStatus?.openPrsAvailable?b.repoStatus.openPrs.length:null,openPullRequestsTruncated:b.repoStatus?.openPrsAvailable?!!b.repoStatus.truncated:null};
        });
        return ok({mode:this.config.start?'read-and-start':'read-only',portfolio:{configured:true,available:true,projects},capacityConfigured:!!this.config.capacity,sessionsConfigured:!!this.config.sessionObservations});
      }
      if(route.kind==='ticket'){
        if(!validAlias(route.project)||!validTicket(route.id))return no(404,'not-found');
        const project=this.config.projects.find(p=>p.alias===route.project),s=this.config.portfolio;
        if(!project||!s)return no(404,'not-found');
        const b=boardFor(this.boards(),project);
        if(!b||!fresh(timestamp(b.asOf),s,now))return no(503,'snapshot-unavailable');
        if(b.mode!=='tickets')return no(404,'not-found');
        if(!b.tickets)return no(503,'snapshot-unavailable');
        const matches=b.tickets.filter(t=>t.id===route.id);
        if(matches.length>1)return no(409,'ambiguous-ticket');
        if(!matches.length)return no(404,'not-found');
        const t=matches[0];
        return ok({project:project.alias,ticketId:route.id,asOf:timestamp(b.asOf),column:state(t.column),status:state(t.status),priority:priority(t.priority)});
      }
      if(route.kind==='capacity'){
        const s=this.config.capacity;if(!s)return no(404,'not-configured');
        const rows=parseProviderCapacity(this.readProtectedJson(s.file,s.publisherUid,128*1024));
        const providers=this.config.providers.map(binding=>{
          const prior=rows.find(p=>p.name===binding.name);
          const checkedAt=timestamp(prior?.checkedAt),isFresh=fresh(checkedAt,s,now);
          const current=!!prior&&isFresh&&(prior.status==='live'||prior.status==='manual');
          const windows=binding.windows.map(b=>{
            const matches=prior?.windows.filter(w=>w.name===b.name)??[];
            const w=matches.length===1?matches[0]:undefined;
            const resetAt=timestamp(w?.resetsAt),resetPassed=!!resetAt&&Date.parse(resetAt)<=now;
            const usable=current&&!!w&&!resetPassed;
            return {window:b.alias,available:usable?w!.available:null,used:usable?w!.used:null,total:usable?w!.total:null,
              unit:w?.unit??null,resetAt:usable?resetAt:null,observed:usable,resetKnown:usable&&!!resetAt};
          });
          return {provider:binding.alias,reportedStatus:prior?.status??'unavailable',checkedAt,fresh:current,windows};
        });
        return ok({providers,authorization:'informational-only'});
      }
      if(route.kind==='sessions'){
        const s=this.config.sessionObservations;if(!s)return no(404,'not-configured');
        const snapshot=parseSessionObservations(this.readProtectedJson(s.file,s.publisherUid,192*1024),now);
        // The independently trusted observation publisher must attest the exact
        // canonical board label. Cross-check it against a current unique board
        // in the ENTIRE protected portfolio (not just scoped board subset).
        // Unknown/duplicate/missing/out-of-scope labels disclose no alias/state/count.
        const portfolio=this.config.portfolio;if(!portfolio)return no(503,'snapshot-unavailable');
        const boards=this.boards(),allowedLabels=new Set<string>();
        for(const a of this.config.sessionProjectAliases){
          const p=this.config.projects.find(p=>p.alias===a);if(!p)continue;
          const matches=boards.filter(b=>b.board===p.board);
          if(matches.length===1&&matches[0].repository===p.repository&&fresh(timestamp(matches[0].asOf),portfolio,now))allowedLabels.add(p.board);
        }
        const captureFresh=fresh(snapshot.capturedAt,s,now);
        return ok({capturedAt:snapshot.capturedAt,stale:!captureFresh||snapshot.stale,sessions:snapshot.rows.filter(r=>r.project!==undefined&&allowedLabels.has(r.project)).map(r=>{
          const current=captureFresh&&fresh(r.lastSeenAt,s,now)&&r.freshness==='fresh';
          return {alias:r.alias,source:r.source,state:current?r.state:'unknown',lastSeenAt:r.lastSeenAt,freshness:current?'fresh':'stale'};
        }),authorization:'informational-only'});
      }
      if(route.kind==='jobs'){
        const s=this.config.jobs;if(!s)return no(404,'not-configured');
        return ok(projectJobs(this.readProtectedJson(s.file,s.publisherUid,512*1024),this.config.projects,s.maxAgeSeconds,now));
      }
      return no(404,'not-found');
    }catch{return no(503,'snapshot-unavailable');}
  }
}
