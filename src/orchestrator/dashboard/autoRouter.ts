import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { TicketParser } from '../../ticketParser';
import { TicketAction, TicketActionStore } from './ticketActions';
import { readPortfolioSnapshot, PortfolioSnapshotBoard } from './portfolioSnapshot';
import { readTicketDetail, TicketDetail } from './ticketDetails';
import { readTicketTriage, TicketTriage } from './ticketTriage';
import { TicketPublishQueue } from './ticketPublisher';
import { readProviderCapacity } from './providerCapacity';
import {DirectTicketLaneConfig,directLaneMatches,assertSeparateDirectLane} from './directTicketLane';

export interface AutoRouterConfig {
  snapshotFile: string;
  inboxRoot: string;
  publishQueue: string;
  publishResults: string;
  capacityFile?: string;
  directLane?: DirectTicketLaneConfig;
}
export interface AutoRouterReport {
  considered: number;
  selected: number;
  needsDecision: number;
  retried: number;
  deferred: number;
  errors: number;
}
type SnapshotTicket = NonNullable<PortfolioSnapshotBoard['tickets']>[number];
type WritableBoard = PortfolioSnapshotBoard & {writeEnabled?: boolean};
type RouteDecision = {state:'selected'|'needs-decision'; agent?:'devin-cli'; reason:string};
type StoredAction = ReturnType<TicketActionStore['all']>[number];
const MAX_PER_RUN = 8;
const sha = (s:unknown): s is string => typeof s==='string' && /^[a-f0-9]{40}$/i.test(s);
const uuid = (s:unknown): s is string => typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const norm = (s:string) => s.trim().toLowerCase().replace(/[-_]+/g,' ').replace(/\s+/g,' ');
const park = (reason:string):RouteDecision => ({state:'needs-decision',reason:reason.slice(0,1200)});
const terminal = new Set(['completed','complete','done','closed','cancelled','canceled','archived','resolved','merged']);
const completed = new Set(['completed','complete','done']);
const active = new Set(['ongoing','in progress','active','doing','claimed','working','running','review','in review','testing']);
const assignableColumns = new Set(['ready','backlog','assistance required','todo','to do','unassigned']);
const asGitBlob = (content:string):string => {
  const bytes=Buffer.from(content,'utf8');
  return createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
};

// Used only for a conservative negative decision: it cannot authorize a publication.
// resolveAuto checks the original immutable action identity even when recording a
// needs-decision. A deleted/changed ticket has no valid current detail to supply.
function identityForRejection(action:TicketAction):TicketDetail {
  return {key:'',revision:'',repository:action.repository,ticketPath:action.ticketPath,blobSha:action.blobSha,markdown:''};
}

function explicitlyWritable(board:WritableBoard):boolean {
  // Legacy/repo-only snapshots have no explicit project write authorization.
  return board.mode==='tickets'&&board.writeEnabled===true;
}

/**
 * Policy only. No provider, GitHub or model calls. A current reviewed triage may
 * delegate a purely technical ticket; otherwise require the explicit Ready plan,
 * real unchecked acceptance criteria and an objective technical signal. Ambiguity
 * fails to the owner's Decision inbox rather than an invented assignment.
 */
export function evaluateAutoAssignment(input:{action:TicketAction;board:WritableBoard;ticket:SnapshotTicket;detail:TicketDetail;triage:TicketTriage[];conflict?:boolean;freeProviderOffline?:boolean}):RouteDecision {
  const {action,board,ticket,detail,triage}=input;
  if(action.kind!=='assign'||action.value!=='auto')return park('No owner Auto assignment request exists for this route.');
  if(!explicitlyWritable(board))return park('This project has not explicitly enabled ticket writes. Enable write access for the project before routing.');
  if(!board.repository||!board.ticketRoot||!board.revision||!sha(action.blobSha)||!sha(ticket.blobSha)||!sha(board.revision)||
     action.project!==board.board||action.repository!==board.repository||action.ticketPath!==board.ticketRoot+'/'+ticket.ticketPath||
     detail.repository!==action.repository||detail.ticketPath!==action.ticketPath||detail.revision!==board.revision||
     detail.key!==ticket.detailKey||action.blobSha!==ticket.blobSha||detail.blobSha!==action.blobSha||asGitBlob(detail.markdown)!==action.blobSha)
    return park('The request does not match the current verified ticket repository, path, revision and Git blob. Refresh the ticket and request Auto again.');
  if(terminal.has(norm(ticket.column))||terminal.has(norm(ticket.status)))return park('Ticket has already been completed or closed.');
  if(active.has(norm(ticket.column))||active.has(norm(ticket.status))||input.conflict)return park('Ticket already has ongoing work or another pending ticket mutation. Coordinate that work before assigning.');
  const escapedId=ticket.id.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  if(escapedId&&board.repoStatus?.openPrs.some(pr=>new RegExp('(^|[^\\w])'+escapedId+'(?![\\w])','i').test(pr.title)))return park('An open pull request names this ticket ID. Reconcile the existing work before assigning.');
  if(!assignableColumns.has(norm(ticket.column))||!assignableColumns.has(norm(ticket.status)))return park('Ticket is blocked or not in an explicitly routable state. Resolve its blockers before assigning.');
  if(!ticket.title.trim()||ticket.title.length>140)return park('Ticket title exceeds the publication format or is missing. Correct it before routing.');
  if(board.tickets?.filter(t=>t.id===ticket.id).length!==1)return park('Duplicate ticket ID in this board. Resolve the duplicate before assigning.');
  const parsed=TicketParser.parse(path.resolve('virtual-auto-board',ticket.ticketPath),detail.markdown,path.resolve('virtual-auto-board'),ticket.column,null);
  if(parsed.id!==ticket.id||parsed.relativePath!==ticket.ticketPath)return park('Ticket content identity differs from the synchronized board. Refresh before assigning.');
  if(terminal.has(norm(parsed.status))||active.has(norm(parsed.status))||!assignableColumns.has(norm(parsed.status)))return park('Ticket Markdown status is not routable. Refresh or resolve its current work before assigning.');
  const pending=parsed.acceptanceCriteria.filter(c=>!c.done&&c.text.trim());
  if(!pending.length)return park('No unchecked acceptance criteria remain. Review closure or clarify the technical outcome before assigning.');
  if(board.blocked.some(t=>t.id===ticket.id))return park('The board planner reports an unresolved blocker for this ticket.');
  if(parsed.dependsOn.some(dep=>{const rows=board.tickets?.filter(t=>t.id===dep)||[];return rows.length!==1||!completed.has(norm(rows[0].column));}))
    return park('One or more declared ticket dependencies are not uniquely completed.');
  const assessments=triage.filter(t=>t.repository===action.repository&&t.ticketPath===ticket.ticketPath);
  if(assessments.length>1)return park('More than one triage record matches this ticket. Refresh the classification.');
  const assessed=assessments[0];
  if(assessed&&(!assessed.current||assessed.blobSha!==action.blobSha))return park('The previous triage is stale for this ticket blob. Re-assess the updated ticket before assigning.');
  if(assessed?.classification==='human-gate')return park('Human decision, product/visual acceptance or production approval required: '+assessed.recommendation);
  if(assessed?.classification==='split')return park('Mixed work must not be assigned wholesale. Prepare a separate technical ticket or explicit technical-only scope before routing: '+assessed.recommendation);

  // Auto only changes a whole ticket's assignee. Never treat a generic business,
  // visual or owner decision as permission to execute a material action. Scan
  // current unchecked criteria and title, not historical Work Log or completed AC.
  const pendingText=[ticket.title,...pending.map(c=>c.text)].join('\n');
  const sensitive=/\b(?:rotate|regenerate|revoke|upload|paste|disclose|store)\b[^\n]{0,80}\b(?:secret(?:s)?|credential(?:s)?|private key|api key|password|certificate|keystore)\b|\b(?:production|prod|public|live)\b[^\n]{0,70}\b(?:deploy|publish|release|approve|submit|submission|rollout|activate|enrollment|billing)\b|\b(?:deploy|publish|release|approve|submit|rollout|activate)\b[^\n]{0,70}\b(?:production|prod|public|live)\b|\b(?:actual purchase|real purchase|paid plan|monthly budget|billing provider|launch approval|legal approval|final sign[ -]?off)\b/i;
  if(sensitive.test(pendingText))return park('Outstanding credential, production publication, spending or approval criteria require an explicit technical-only scope.');
  // A current agent-ready audit is blob-bound and may override an obsolete human
  // assistance label for objective tests. Otherwise require actual Ready plan.
  if(assessed?.classification!=='agent-ready') {
    if(!board.ready.some(t=>t.id===ticket.id&&t.ticketPath===ticket.ticketPath))return park('Ticket has no current agent-ready triage and is not an explicit Ready candidate.');
    if(parsed.assignee&&norm(parsed.assignee)!=='auto')return park('Ready ticket already names an assignee. Reconcile ownership before automatic reassignment.');
    const text=[ticket.title,parsed.summary,parsed.type||'',...parsed.labels,...pending.map(c=>c.text)].join('\n');
    const human=/\b(?:human[ -]?only|needs[ -]?decision|owner[ -]?approval|manual approval|approval required|owner must|user must|physical (?:device|gamepad|hardware)|look[ -]?and[ -]?feel|visual (?:acceptance|review)|art (?:acceptance|review)|creative direction|product decision|design approval|fun[ -]?gate|playtest|subjective|market decision|privacy approval|produktionsgodkännande)\b/i;
    if(human.test(text))return park('Ready ticket includes a potential human, creative, physical-device or product decision. Obtain a current technical triage first.');
    const technical=/\b(?:unit tests?|integration tests?|automated tests?|headless|emulator|test suite|regression|deterministic|build|compile|lint|typecheck|refactor|bugfix|bug fix|fix|assert|api endpoint|http status|schema|migration|parser|validation|ci check|sandbox|benchmark|read-only audit)\b/i;
    if(!technical.test(text))return park('Ready criteria do not identify a sufficiently objective technical implementation or verification outcome.');
  }
  if(norm(ticket.assignee||'')==='devin cli'||norm(parsed.assignee||'')==='devin cli')return park('Ticket is already assigned to the eligible local Devin agent. No redundant assignment publication is needed.');
  if(input.freeProviderOffline)return park('The local Devin provider is explicitly offline. No alternate paid provider is authorized.');
  return {state:'selected',agent:'devin-cli',reason:'Conservative technical assignment: '+(assessed?.classification==='agent-ready'?'current blob-matched agent-ready triage.':'explicit Ready plan, objective unchecked criteria and resolved dependencies.')+' Queue assignment PR only; no agent dispatch or paid usage. A later runner must verify an explicitly free local Devin model and all dispatch safeguards.'};
}

function safeAction(action:TicketAction):boolean {
  return uuid(action.id)&&typeof action.project==='string'&&action.project.length>0&&typeof action.repository==='string'&&
    /^[\w.-]+\/[\w.-]+$/.test(action.repository)&&action.repository.split('/').every(p=>p!=='.'&&p!=='..')&&
    typeof action.ticketPath==='string'&&action.ticketPath.length<=200&&action.ticketPath.endsWith('.md')&&
    action.ticketPath.split('/').every(p=>/^[\w .-]+$/.test(p)&&p!=='.'&&p!=='..'&&!p.startsWith('.'))&&sha(action.blobSha)&&Number.isFinite(Date.parse(action.requestedAt));
}

function conflicts(actions:StoredAction[],current:StoredAction,predecessorId?:string):boolean {
  return actions.some(a=>a.id!==current.id&&a.repository===current.repository&&a.ticketPath===current.ticketPath&&a.blobSha===current.blobSha&&
    a.id!==predecessorId&&
    (a.publication!==undefined||['routed','pending'].includes(a.state)||(['awaiting-orchestration','waiting-for-predecessor'].includes(a.state)&&
      (a.requestedAt<current.requestedAt||(a.requestedAt===current.requestedAt&&a.id<current.id)))));
}

/** Process only owner-authenticated requests previously written by TicketActionStore.
 * The server must protect inboxRoot from direct untrusted writes, as for the
 * other control queues. This fallback does not approve, run, pay for, or merge
 * any work. A separate scoped publisher handles the queued assignment PR.
 */
export function processAutoQueue(config:AutoRouterConfig):AutoRouterReport {
  const roots=[config.inboxRoot,config.publishQueue,config.publishResults];
  assertSeparateDirectLane(config.directLane,roots);
  if(!path.isAbsolute(config.snapshotFile)||roots.some(r=>!path.isAbsolute(r))||new Set(roots.map(r=>path.resolve(r))).size!==roots.length)throw new Error('Invalid Auto router configuration');
  for(const root of roots){if(fs.existsSync(root)&&!fs.lstatSync(root).isDirectory())throw new Error('Invalid Auto router data directory');}
  const report:AutoRouterReport={considered:0,selected:0,needsDecision:0,retried:0,deferred:0,errors:0};
  const publisher=new TicketPublishQueue(config.publishQueue,config.publishResults),store=new TicketActionStore(config.inboxRoot,publisher,config.directLane);
  const actions=store.all().sort((a,b)=>a.requestedAt.localeCompare(b.requestedAt)||a.id.localeCompare(b.id));
  const pending=actions.filter(a=>a.kind==='assign'&&a.value==='auto'&&(!a.route||a.route.state==='selected')&&!a.publication&&a.state!=='blocked');
  if(!pending.length)return report;
  // Invalid/missing portfolio or triage is a transient sync failure. Leave the
  // owner requests untouched and let the next timer wake retry; never guess.
  const boards=readPortfolioSnapshot(config.snapshotFile),triage=readTicketTriage(config.snapshotFile);
  let freeProviderOffline=false;
  if(config.capacityFile&&fs.existsSync(config.capacityFile)){
    try{
      const capacity=readProviderCapacity(config.capacityFile);
      const relevant=capacity.filter(p=>/\bdevin\b/i.test(p.name)&&!/\b(?:cloud|max|enterprise)\b/i.test(p.name));
      freeProviderOffline=relevant.length>0&&relevant.every(p=>p.status==='offline');
    }catch{/* Unknown capacity cannot authorize paid usage or dispatch. */}
  }
  for(const action of pending.slice(0,MAX_PER_RUN)){
    report.considered++;
    try{
      if(!safeAction(action)){report.errors++;continue;}
      // Re-read durable action state each time: prior iterations and the Dot may
      // have resolved or enqueued the same ticket while this timer was running.
      const currentActions=store.all();const live=currentActions.find(a=>a.id===action.id);
      if(!live||live.publication||live.route?.state==='needs-decision'||live.state==='blocked'){report.deferred++;continue;}
      const identity=identityForRejection(live);
      const boardMatches=boards.filter(b=>b.repository===live.repository&&b.board===live.project);
      const board=boardMatches.length===1?boardMatches[0]:undefined;
      let decision:RouteDecision=park('Ticket is no longer uniquely registered in this project. Refresh before routing.');
      let detail=identity,title='Unavailable ticket';
      if(board){
        const tickets=board.tickets?.filter(t=>board.ticketRoot+'/'+t.ticketPath===live.ticketPath)||[];
        if(tickets.length===1){const ticket=tickets[0];title=ticket.title;
          if(!explicitlyWritable(board))decision=park('This project has not explicitly enabled ticket writes. Enable write access for the project before routing.');
          else if(!ticket.detailKey||ticket.blobSha!==live.blobSha&&!store.predecessor(live,ticket.blobSha||''))decision=park('Ticket changed after this Auto request or its verified detail is unavailable. Refresh and request Auto again.');
          else if(terminal.has(norm(ticket.column))||terminal.has(norm(ticket.status)))decision=park('Ticket has already been completed or closed.');
          else {
            // Read only exact current detail via the existing cache validator.
            try{
              detail=readTicketDetail(config.snapshotFile,ticket.detailKey).detail;
              const isDirect=directLaneMatches(config.directLane,live);
              const previousComments=currentActions.filter(a=>a.kind==='comment'&&a.repository===live.repository&&a.project===live.project&&a.ticketPath===live.ticketPath&&a.requestedAt<live.requestedAt&&a.blobSha===live.blobSha);
              // Never prematurely resolve Auto while its preceding owner comment
              // is being committed or the portfolio still shows the pre-comment blob.
              if(isDirect&&previousComments.some(a=>a.publicationLane==='direct'&&(a.state==='direct-queued'||a.state==='committed'&&a.directReceipt?.afterBlobSha!==ticket.blobSha))){report.deferred++;continue;}
              const predecessor=store.predecessor(live,detail.blobSha);
              decision=evaluateAutoAssignment({action:predecessor?{...live,blobSha:detail.blobSha}:live,board,ticket,detail,triage,conflict:conflicts(currentActions,live,predecessor?.id),freeProviderOffline});
              if(decision.state==='selected'&&isDirect)decision={...decision,reason:decision.reason.replace('Queue assignment PR only','Queue audited direct Markdown assignment only')};
            }catch{decision=park('The exact current ticket-detail cache could not be verified. Refresh the portfolio and request Auto again.');}
          }
        }
      }
      if(live.route?.state==='selected'){
        // A selected route persisted before publication (e.g. crash/queue failure)
        // is retried using EXACTLY its prior state/agent/reason, never re-selected.
        // The current policy must still allow the exact ticket to be published.
        if(decision.state!=='selected'){report.deferred++;continue;}
        store.resolveAuto(live.id,detail,title,live.route);report.retried++;continue;
      }
      if(decision.state==='selected'){
        store.resolveAuto(live.id,detail,title,decision);report.selected++;
      }else{
        store.resolveAuto(live.id,identity,title,decision);report.needsDecision++;
      }
    }catch{report.errors++;/* Existing immutable selection can safely retry next wake. */}
  }
  return report;
}
