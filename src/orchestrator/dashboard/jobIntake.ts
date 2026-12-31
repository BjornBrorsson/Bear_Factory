import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { TicketParser } from '../../ticketParser';
import { TicketActionStore } from './ticketActions';
import { TicketPublishJob, TicketPublishQueue, TicketPublishResult } from './ticketPublisher';
import { PortfolioSnapshotBoard, readPortfolioSnapshot } from './portfolioSnapshot';
import { readTicketDetail, TicketDetail } from './ticketDetails';
import { readTicketTriage, TicketTriage } from './ticketTriage';
import { readProviderCapacity } from './providerCapacity';
import type { TicketReviewResult } from '../review/ticketReviewWorker';
import type { DirectTicketResult } from './directTicketActions';
import {DirectTicketLaneConfig,assertSeparateDirectLane,directLaneMatches,directLaneReceipt,validateDirectTicketLane} from './directTicketLane';

export interface JobIntakeConfig {snapshotFile:string;inboxRoot:string;publishQueue:string;publishResults:string;jobDirectory:string;capacityFile?:string;reviewResults?:string;directLane?:DirectTicketLaneConfig;}
export interface VerifiedOwnerFeedback {id:string;value:string;requestedAt:string;checkedAt:string;baseSha:string;commitSha:string;beforeBlobSha:string;afterBlobSha:string;}
export type ExecutionAssignmentEvidence = {kind?:'pull-request';publicationUrl:string;headSha:string;baseSha:string;mergeSha:string;reviewSessionId:string;commitSha?:never;beforeBlobSha?:never;afterBlobSha?:never;requestedBlobSha?:never;checkedAt?:never;ownerFeedback?:never}|{kind:'direct';baseSha:string;commitSha:string;beforeBlobSha:string;afterBlobSha:string;requestedBlobSha:string;checkedAt:string;publicationUrl?:never;headSha?:never;mergeSha?:never;reviewSessionId?:never;ownerFeedback?:VerifiedOwnerFeedback};
/** Immutable coordinator evidence; not an executable command or a spend authorization. */
export interface ExecutionJobSpec {
  schemaVersion:1; id:string; actionId:string; state:'queued'; project:string; repository:string;
  ticketPath:string; ticketId:string; title:string; revision:string; blobSha:string; baseBranch:string;
  provider:'devin-cli'; model:'swe-2-1-medium'; requiresLiveFreeEntitlement:true;
  objective:string; acceptanceCriteria:string[]; sourceMarkdown:string; createdAt:string;
  assignment:ExecutionAssignmentEvidence;
}
export interface JobIntakeReport {considered:number;queued:number;deferred:number;alreadyQueued:number;errors:number;}
type StoredAction=ReturnType<TicketActionStore['all']>[number];
type SnapshotTicket=NonNullable<PortfolioSnapshotBoard['tickets']>[number];
type Eligibility={allowed:true;objective:string;acceptanceCriteria:string[]}|{allowed:false;reason:string};
const MAX_PER_RUN=8;
const MAX_TICKET_BYTES=30*1024;
const sha=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{40}$/i.test(s);
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const safeRepo=(s:unknown):s is string=>typeof s==='string'&&/^[\w.-]+\/[\w.-]+$/.test(s)&&s.split('/').every(p=>p!=='.'&&p!=='..');
const safePath=(s:unknown):s is string=>typeof s==='string'&&s.length<=200&&s.endsWith('.md')&&s.split('/').every(p=>/^[\w .-]+$/.test(p)&&p!=='.'&&p!=='..'&&!p.startsWith('.'));
const timestamp=(s:unknown):s is string=>typeof s==='string'&&Number.isFinite(Date.parse(s));
const norm=(s:string)=>s.trim().toLowerCase().replace(/[-_]+/g,' ').replace(/\s+/g,' ');
const allowedState=new Set(['ready','backlog','assistance required','todo','to do','unassigned']);
const completed=new Set(['completed','complete','done']);
const blob=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
// Match probable values, not mere references to secret names or environment variables.
export const secretLike=(s:string)=>/(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|cfat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{18,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_ -]?key|client[_ -]?secret|password|access[_ -]?token)\s*[:=]\s*["'][^"'\r\n]{12,}["'])/i.test(s);
export const sensitive=/\b(?:rotate|regenerate|revoke|upload|paste|disclose|store)\b[^\n]{0,80}\b(?:secret(?:s)?|credential(?:s)?|private key|api key|password|certificate|keystore)\b|\b(?:production|prod|public|live)\b[^\n]{0,70}\b(?:deploy|publish|release|approve|submit|submission|rollout|activate|enrollment|billing)\b|\b(?:deploy|publish|release|approve|submit|rollout|activate)\b[^\n]{0,70}\b(?:production|prod|public|live)\b|\b(?:actual purchase|real purchase|paid plan|monthly budget|billing provider|launch approval|legal approval|final sign[ -]?off)\b/i;
export const human=/\b(?:human[ -]?only|needs[ -]?decision|owner[ -]?approval|manual approval|approval required|owner must|user must|physical (?:device|gamepad|hardware)|look[ -]?and[ -]?feel|visual (?:acceptance|review)|art (?:acceptance|review)|creative direction|product decision|design approval|fun[ -]?gate|playtest|subjective|market decision|privacy approval)\b/i;
const technical=/\b(?:unit tests?|integration tests?|automated tests?|headless|emulator|test suite|regression|deterministic|build|compile|lint|typecheck|refactor|bugfix|bug fix|fix|assert|api endpoint|http status|schema|migration|parser|validation|ci check|sandbox|benchmark|read-only audit|verify|verification|fixture|mock|diagnostic|command|cli|path)\b/i;
export const creative=/\b(?:art(?:work| assets?| direction)?|visual assets?|3d models?|character models?|environment assets?|concept art|textures?|rigging|animation|voiceover|voice acting|audio production|music production|rendering|sculpt(?:ing)?|Tripo3D|ElevenLabs)\b/i;
const deny=(reason:string):Eligibility=>({allowed:false,reason});

function parseSection(markdown:string,header:RegExp):string[] {
  const sections:string[]=[];let active=false,level=0,body:string[]=[];
  for(const line of markdown.split(/\r?\n/)){
    const heading=line.match(/^(#{2,6})\s+(.+?)\s*#*\s*$/);
    if(active&&heading&&heading[1].length<=level){sections.push(body.join('\n').trim());active=false;body=[];}
    if(heading&&header.test(heading[2])){active=true;level=heading[1].length;body=[];continue;}
    if(active)body.push(line);
  }
  if(active)sections.push(body.join('\n').trim());return sections.filter(Boolean);
}
function outstandingAcceptance(markdown:string):string[] {
  // Only an explicit acceptance section authorizes work; ignore historical
  // Work Log checkboxes or incidental lists unrelated to the definition of done.
  return parseSection(markdown,/^acceptance criteria\b|^definition of done\b/i).flatMap(section=>section.split(/\r?\n/)
    .map(line=>line.match(/^\s*[-*]\s+\[ \]\s+(.+)$/)?.[1]?.trim()).filter((s):s is string=>!!s));
}

export function validOwnerFeedback(f:unknown):f is VerifiedOwnerFeedback {const v=f as VerifiedOwnerFeedback;return !!v&&uuid(v.id)&&typeof v.value==='string'&&v.value.trim()===v.value&&v.value.length>0&&Buffer.byteLength(v.value)<=4000&&!/[\x00-\x09\x0b-\x1f\x7f]/.test(v.value)&&!secretLike(v.value)&&timestamp(v.requestedAt)&&timestamp(v.checkedAt)&&Date.parse(v.checkedAt)>=Date.parse(v.requestedAt)&&sha(v.baseSha)&&sha(v.commitSha)&&v.baseSha!==v.commitSha&&sha(v.beforeBlobSha)&&sha(v.afterBlobSha)&&v.beforeBlobSha!==v.afterBlobSha;}
export const ownerFeedbackSuffix=(f:VerifiedOwnerFeedback)=>'\n\n## Factory comment ('+f.requestedAt+')\n\n'+f.value+'\n';
export function deriveExecutionPrompt(markdown:string,title:string,summary:string,feedback?:VerifiedOwnerFeedback):{objective:string;acceptanceCriteria:string[];eligible:boolean}{
 // Comments are transport evidence, not free-form ticket sections. Only the
 // exact preceding owner-authenticated direct comment is included as context.
 // Ignore arbitrary historical Factory comment headings (including forged AC).
 const cut=markdown.search(/^## Factory comment \(/m), ticketBody=cut<0?markdown:markdown.slice(0,cut);
 const feedbackValid=!feedback||validOwnerFeedback(feedback)&&markdown.endsWith(ownerFeedbackSuffix(feedback));
 const acceptanceCriteria=outstandingAcceptance(ticketBody);
 const requirements=parseSection(ticketBody,/^(?:requirements(?:\s*&\s*scope)?|technical specification|implementation guide|description|proposed approach)\b/i).join('\n\n');
 const objective=[title,summary,requirements,feedback&&feedbackValid?'Verified owner feedback (additional task context):\n'+feedback.value:''].filter(Boolean).join('\n\n');
 const outstanding=[title,...acceptanceCriteria].join('\n');
 const uncertain=feedback&&(/\b(?:cancel|abort|stop|hold|pause|wait|ignore|instead of|do not proceed|don't proceed|new acceptance criteria|replace (?:the )?scope)\b/i.test(feedback.value)||/^#{1,6}\s/m.test(feedback.value));
 return {objective,acceptanceCriteria,eligible:feedbackValid&&!uncertain&&!!title.trim()&&!!summary.trim()&&!!objective.trim()&&objective.length<=12000&&acceptanceCriteria.length>0&&acceptanceCriteria.length<=30&&acceptanceCriteria.every(c=>c.length<=1000)&&!secretLike(markdown)&&!sensitive.test(outstanding)&&!human.test(outstanding)&&!sensitive.test(objective)&&!(feedback&&human.test(feedback.value))};
}

/** Pure, conservative execution-intake eligibility. No model or GitHub request. */
export function evaluateJobIntake(input:{action:StoredAction;board:PortfolioSnapshotBoard;ticket:SnapshotTicket;detail:TicketDetail;triage:TicketTriage[];review?:TicketReviewResult;direct?:DirectTicketResult;feedback?:VerifiedOwnerFeedback;conflict?:boolean;freeProviderOffline?:boolean}):Eligibility {
  const {action,board,ticket,detail,triage,review,direct,feedback}=input;
  const chosen=action.value==='auto'?action.route?.state==='selected'?action.route.agent:undefined:action.value;
  if(action.kind!=='assign'||chosen!=='devin-cli')return deny('No verified free-local Devin assignment is selected; paid or external runners are not eligible.');
  if(board.mode!=='tickets'||board.writeEnabled!==true||board.repoStatus?.private!==true)return deny('Only explicitly write-enabled private ticket boards are eligible.');
  if(!board.repoStatus.defaultBranch||board.repoStatus.openPrsAvailable!==true||board.repoStatus.truncated===true)return deny('Current open-PR inventory or base branch cannot be verified. Wait for a complete portfolio refresh.');
  if(direct){if(review||direct.id!==action.id||direct.state!=='committed'||direct.repository!==action.repository||direct.ticketPath!==action.ticketPath||direct.requestedBlobSha!==action.blobSha||!sha(direct.beforeBlobSha)||!sha(direct.afterBlobSha)||direct.afterBlobSha===direct.beforeBlobSha||!sha(direct.baseSha)||!sha(direct.commitSha)||direct.baseSha===direct.commitSha||!timestamp(direct.checkedAt)||Date.parse(direct.checkedAt)<Date.parse(action.requestedAt)||action.publicationLane!=='direct'||action.directReceipt?.commitSha!==direct.commitSha)return deny('Exact protected direct assignment receipt is not verified.');}
  else if(!review||review.id!==action.id||review.state!=='merged'||!sha(review.headSha)||!sha(review.baseSha)||!sha(review.mergeSha)||
     typeof review.reviewSessionId!=='string'||!review.reviewSessionId.trim()||review.reviewSessionId.length>200||!timestamp(review.checkedAt))return deny('Independent review and exact merged assignment receipt are not complete.');
  if(!sha(action.blobSha)||!sha(board.revision)||!sha(ticket.blobSha)||!safePath(action.ticketPath)||!safeRepo(board.repository)||
     board.board!==action.project||board.repository!==action.repository||board.ticketRoot+'/'+ticket.ticketPath!==action.ticketPath||
     detail.repository!==action.repository||detail.ticketPath!==action.ticketPath||detail.revision!==board.revision||detail.key!==ticket.detailKey||detail.blobSha!==ticket.blobSha||blob(detail.markdown)!==ticket.blobSha)
    return deny('Current ticket cache does not match the exact approved repository, path, revision and Git blob.');
  if(ticket.blobSha===action.blobSha||Date.parse(board.asOf)<Date.parse(direct?.checkedAt||review!.checkedAt)||direct&&ticket.blobSha!==direct.afterBlobSha)return deny('Portfolio has not yet verified the exact assignment. Wait until the current ticket blob is synchronized.');
  if(board.tickets?.filter(t=>t.id===ticket.id).length!==1)return deny('Duplicate ticket ID; resolve before execution intake.');
  if(!allowedState.has(norm(ticket.column))||!allowedState.has(norm(ticket.status))||board.blocked.some(t=>t.id===ticket.id)||input.conflict)return deny('Ticket is completed, blocked, already ongoing, or a concurrent owner action/job exists.');
  if(ticket.assignee!=='devin-cli')return deny('Synchronized ticket assignee differs from the verified selected local Devin agent.');
  const escapedId=ticket.id.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  if(escapedId&&board.repoStatus.openPrs.some(pr=>new RegExp('(^|[^\\w])'+escapedId+'(?![\\w])','i').test(pr.title)||pr.title.toLowerCase().includes(ticket.title.toLowerCase())))return deny('An open pull request names this ticket. Reconcile conflicting work before execution intake.');
  if(Buffer.byteLength(detail.markdown)>MAX_TICKET_BYTES)return deny('Ticket source exceeds the bounded immutable intake payload. Split the work.');
  if(secretLike(detail.markdown))return deny('Possible embedded credential in ticket. No source was copied into an execution job.');
  const virtual=path.resolve('virtual-job-board');const parsed=TicketParser.parse(path.resolve(virtual,ticket.ticketPath),detail.markdown,virtual,ticket.column,null);
  if(parsed.id!==ticket.id||parsed.relativePath!==ticket.ticketPath||parsed.assignee!=='devin-cli'||!allowedState.has(norm(parsed.status)))return deny('Ticket Markdown identity, assignee or status conflicts with the synchronized ticket.');
  if(parsed.dependsOn.some(dep=>{const rows=board.tickets?.filter(t=>t.id===dep)||[];return rows.length!==1||!completed.has(norm(rows[0].column));}))return deny('A declared dependency is not uniquely completed.');
  if(direct&&direct.beforeBlobSha!==action.blobSha&&!feedback||feedback&&(!direct||!validOwnerFeedback(feedback)||direct.beforeBlobSha!==action.blobSha&&feedback.beforeBlobSha!==action.blobSha||feedback.afterBlobSha!==direct.beforeBlobSha||Date.parse(feedback.checkedAt)>Date.parse(direct.checkedAt)))return deny('Exact preceding owner feedback continuity could not be verified.');
  // Parse objective/summary from the pre-comment ticket body: arbitrary comment
  // headings cannot redefine the acceptance criteria or impersonate owner text.
  const body=detail.markdown.split(/^## Factory comment \(/m)[0];const scopeParsed=TicketParser.parse(path.resolve(virtual,ticket.ticketPath),body,virtual,ticket.column,null);
  const {acceptanceCriteria,objective,eligible}=deriveExecutionPrompt(detail.markdown,scopeParsed.title,scopeParsed.summary,feedback);
  if(feedback&&!eligible)return deny('Owner feedback changes or ambiguously expands the execution scope. Ask for explicit revised technical criteria.');
  if(!acceptanceCriteria.length||acceptanceCriteria.length>30||acceptanceCriteria.some(c=>c.length>1000))return deny('No bounded explicit unchecked acceptance criteria are available. Review or split the ticket.');
  if(!parsed.title.trim()||!parsed.summary.trim()||!objective.trim()||objective.length>12000)return deny('Missing or overly broad technical objective. Clarify or split the ticket.');
  // Explicit triage never authorizes credentials or production actions. If the
  // outstanding AC clearly asks for an owner decision, split instead of executing.
  const outstanding=[parsed.title,...acceptanceCriteria].join('\n');
  if(sensitive.test(outstanding)||human.test(outstanding)||sensitive.test(objective))return deny('Outstanding objective or acceptance criteria require credential, production, spending, physical-device, visual or owner decisions. Split technical work first.');
  if(direct&&(creative.test(outstanding+'\n'+objective)||/^ART[-_]/i.test(ticket.id)))return deny('Creative, visual, art or media work cannot enter the free code execution lane.');
  const assessments=triage.filter(t=>t.repository===action.repository&&t.ticketPath===ticket.ticketPath);
  if(assessments.length>1)return deny('Multiple triage records match this ticket. Reconcile before execution intake.');
  const assessed=assessments[0];
  if(assessed?.classification==='human-gate'||assessed?.classification==='split')return deny('The ticket remains human-gated or mixed. Create a separately bounded technical ticket.');
  const currentReady=board.ready.some(t=>t.id===ticket.id&&t.ticketPath===ticket.ticketPath);
  const currentTriage=assessed?.classification==='agent-ready'&&assessed.current&&assessed.blobSha===ticket.blobSha;
  // Carry an agent-ready audit over an assignment-only merge only when the
  // snapshot is exactly the independently verified merge commit and its audit
  // was for the pre-assignment blob. A later commit needs its own Ready/audit.
  const assignmentOnlyTriage=assessed?.classification==='agent-ready'&&assessed.blobSha===(direct?.beforeBlobSha||action.blobSha)&&board.revision===(direct?.commitSha||review!.mergeSha);
  if(!currentReady&&!currentTriage&&!assignmentOnlyTriage)return deny('No current explicit Ready candidate or blob-verified agent-ready triage. Refresh classification.');
  const objectiveEvidence=[parsed.title,...acceptanceCriteria,parsed.summary,parsed.type||'',...parsed.labels].join('\n');
  if(!technical.test(objectiveEvidence))return deny('Ticket does not identify a sufficiently objective technical implementation or verification outcome.');
  if(!currentTriage&&!assignmentOnlyTriage&&human.test(objectiveEvidence+'\n'+objective))return deny('Ready work has unclear human/product scope. Obtain current technical-only triage first.');
  if(input.freeProviderOffline)return deny('Local Devin provider is explicitly offline; no alternate paid dispatch authorized.');
  return {allowed:true,objective,acceptanceCriteria};
}

function regular<T>(file:string,limit=65536):T {const s=fs.lstatSync(file);if(!s.isFile()||s.size>limit)throw new Error('Invalid coordinator record');return JSON.parse(fs.readFileSync(file,'utf8')) as T;}
function selectedAgent(action:StoredAction){return action.value==='auto'?action.route?.state==='selected'?action.route.agent:undefined:action.value;}
function verifiedPublication(action:StoredAction,config:JobIntakeConfig,reviewDir:string):{publication:TicketPublishResult;review:TicketReviewResult}|undefined {
  if(!uuid(action.id)||action.kind!=='assign'||selectedAgent(action)!=='devin-cli'||!safeRepo(action.repository)||!safePath(action.ticketPath)||!sha(action.blobSha)||!timestamp(action.requestedAt))return undefined;
  const reviewFile=path.join(reviewDir,'review-'+action.id+'.json'),reviewStat=fs.lstatSync(reviewFile);
  if(process.platform!=='win32'&&((reviewStat.mode&0o022)!==0||(reviewStat.uid!==0&&reviewStat.uid!==process.getuid?.())))return undefined;
  const review=regular<TicketReviewResult>(reviewFile);
  const publication=regular<TicketPublishResult>(path.join(config.publishResults,'publish-'+action.id+'.json'));
  const job=regular<TicketPublishJob>(path.join(config.publishQueue,'publish-'+action.id+'.json'));
  const url=publication.url;
  if(publication.id!==action.id||publication.state!=='published'||!timestamp(publication.completedAt)||typeof url!=='string'||!url.startsWith('https://github.com/'+action.repository+'/pull/')||!/^\d+$/.test(url.slice(('https://github.com/'+action.repository+'/pull/').length))||review.id!==action.id||review.state!=='merged'||!timestamp(review.checkedAt)||Date.parse(review.checkedAt)<Date.parse(publication.completedAt)||Date.parse(publication.completedAt)<Date.parse(action.requestedAt)||
     job.id!==action.id||job.project!==action.project||job.repository!==action.repository||job.requestedAt!==action.requestedAt||job.mutation?.kind!=='assign'||job.mutation.ticketPath!==action.ticketPath||job.mutation.blobSha!==action.blobSha||job.mutation.value!=='devin-cli')return undefined;
  return {publication,review};
}
function protectedRecord<T>(file:string):T {const s=fs.lstatSync(file);if(process.platform!=='win32'&&((s.mode&0o022)!==0||(s.uid!==0&&s.uid!==process.getuid?.())))throw new Error('Coordinator receipt is not protected');return regular<T>(file);}
function exactQueuedDirect(action:StoredAction,lane:DirectTicketLaneConfig,kind:'comment'|'assign',value:string):boolean {const job=regular<TicketPublishJob>(path.join(lane.queue,'publish-'+action.id+'.json'));return job.id===action.id&&job.project===action.project&&job.repository===action.repository&&job.requestedAt===action.requestedAt&&job.markdown===''&&job.mutation?.kind===kind&&job.mutation.ticketPath===action.ticketPath&&job.mutation.blobSha===action.blobSha&&job.mutation.value===value;}
function verifiedDirect(action:StoredAction,config:JobIntakeConfig,actions:StoredAction[]):{receipt:DirectTicketResult;feedback?:VerifiedOwnerFeedback}|undefined {
  const lane=config.directLane;if(!lane||!directLaneMatches(lane,action)||!uuid(action.id)||action.kind!=='assign'||selectedAgent(action)!=='devin-cli'||!safeRepo(action.repository)||!safePath(action.ticketPath)||!sha(action.blobSha)||!timestamp(action.requestedAt)||action.publicationLane!=='direct'||fs.existsSync(path.join(config.publishQueue,'publish-'+action.id+'.json'))||fs.existsSync(path.join(config.publishResults,'publish-'+action.id+'.json')))return undefined;
  function receipt(a:StoredAction):DirectTicketResult|undefined {const r=directLaneReceipt(lane,a);if(!r||r.state!=='committed'||!sha(r.beforeBlobSha)||!sha(r.afterBlobSha)||!sha(r.baseSha)||!sha(r.commitSha)||r.beforeBlobSha===r.afterBlobSha||r.baseSha===r.commitSha||Date.parse(r.checkedAt)<Date.parse(a.requestedAt))return undefined;const protectedResult=protectedRecord<DirectTicketResult>(path.join(lane!.results,'direct-result-'+a.id+'.json'));const intent=protectedRecord<DirectTicketResult>(path.join(lane!.results,'direct-intent-'+a.id+'.json'));if(JSON.stringify(r)!==JSON.stringify(protectedResult)||(['id','repository','ticketPath','requestedBlobSha','beforeBlobSha','afterBlobSha','baseSha','commitSha'] as const).some(k=>intent[k]!==r[k]))return undefined;return r;}
  const r=receipt(action);if(!r||!exactQueuedDirect(action,lane,'assign','devin-cli'))return undefined;
  let feedback:VerifiedOwnerFeedback|undefined;
  const candidates=actions.filter(a=>a.kind==='comment'&&a.repository===action.repository&&a.project===action.project&&a.ticketPath===action.ticketPath&&a.requestedAt<action.requestedAt&&a.publicationLane==='direct'&&(r.beforeBlobSha===action.blobSha||a.blobSha===action.blobSha)).map(a=>({a,r:receipt(a)})).filter(({a,r:p})=>p&&p.beforeBlobSha===a.blobSha&&p.afterBlobSha===r.beforeBlobSha&&Date.parse(p.checkedAt)<=Date.parse(r.checkedAt)&&exactQueuedDirect(a,lane,'comment',a.value));if(candidates.length>1||r.beforeBlobSha!==action.blobSha&&candidates.length!==1)return undefined;if(candidates.length===1){const {a,r:p}=candidates[0];feedback={id:a.id,value:a.value,requestedAt:a.requestedAt,checkedAt:p!.checkedAt,baseSha:p!.baseSha!,commitSha:p!.commitSha!,beforeBlobSha:p!.beforeBlobSha!,afterBlobSha:p!.afterBlobSha!};if(!validOwnerFeedback(feedback))return undefined;}
  return {receipt:r,feedback};
}

function writeAtomic(file:string,record:unknown,immutable=false):boolean {
  const temp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(record),{mode:0o640,flag:'wx'});
  try{
    fs.chmodSync(temp,0o640);
    if(immutable){try{fs.linkSync(temp,file)}catch(e:any){if(e.code==='EEXIST')return false;throw e;}}
    else fs.renameSync(temp,file);
    return true;
  }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}
function statusConflict(actions:StoredAction[],action:StoredAction):boolean {
  // Existing earlier merged metadata is not ongoing, but a pending/newer
  // mutation of this ticket can invalidate the scoped executable objective.
  return actions.some(other=>other.id!==action.id&&other.repository===action.repository&&other.ticketPath===action.ticketPath&&
    (['queued','direct-queued','published','routed','pending','awaiting-orchestration','waiting-for-predecessor','review-approved','waiting'].includes(other.state)||
      (['merged','committed'].includes(other.state)&&(other.requestedAt>action.requestedAt||(other.requestedAt===action.requestedAt&&other.id>action.id)))));
}

/** Durable local-only intake. Root/daemon must keep the queue and receipt dirs
 * coordinator-owned, with the isolated execution provider unable to write them.
 * This code NEVER clones a repository, runs a command, calls a model or writes
 * GitHub; the eventual executor must independently revalidate the exact live
 * base commit, entitlement and provider isolation before doing any work.
 */
export function processJobIntake(config:JobIntakeConfig):JobIntakeReport {
  const reviewDir=config.reviewResults||path.join(path.dirname(config.publishResults),'review-results');
  const roots=[config.inboxRoot,config.publishQueue,config.publishResults,config.jobDirectory,reviewDir];
  if(config.directLane){config={...config,directLane:validateDirectTicketLane(config.directLane)};assertSeparateDirectLane(config.directLane,roots);const s=fs.lstatSync(config.directLane!.results);if(!s.isDirectory()||process.platform!=='win32'&&((s.mode&0o022)!==0||(s.uid!==0&&s.uid!==process.getuid?.())))throw new Error('Direct receipt directory must be protected');}
  if(!path.isAbsolute(config.snapshotFile)||roots.some(r=>!path.isAbsolute(r))||new Set(roots.map(r=>path.resolve(r))).size!==roots.length)throw new Error('Invalid execution job intake configuration');
  for(const root of roots)if(fs.existsSync(root)&&!fs.lstatSync(root).isDirectory())throw new Error('Invalid coordinator data directory');
  if(process.platform!=='win32'&&fs.existsSync(reviewDir)){const s=fs.lstatSync(reviewDir);if((s.mode&0o022)!==0||(s.uid!==0&&s.uid!==process.getuid?.()))throw new Error('Review results must be coordinator-owned and protected from runner writes');}
  fs.mkdirSync(config.jobDirectory,{recursive:true,mode:0o750});
  const report:JobIntakeReport={considered:0,queued:0,deferred:0,alreadyQueued:0,errors:0};
  const store=new TicketActionStore(config.inboxRoot,new TicketPublishQueue(config.publishQueue,config.publishResults),config.directLane);
  const actions=store.all();
  const sameDefault=path.resolve(reviewDir)===path.resolve(path.join(path.dirname(config.publishResults),'review-results'));
  const merged=actions.filter(a=>a.kind==='assign'&&selectedAgent(a)!==undefined&&uuid(a.id)&&
    (a.publication?.state==='committed'&&a.publicationLane==='direct'||a.publication?.state==='merged'||(!sameDefault&&a.publication?.state==='published'&&(()=>{try{return regular<TicketReviewResult>(path.join(reviewDir,'review-'+a.id+'.json')).state==='merged'}catch{return false}})())));
  const jobFile=(id:string)=>path.join(config.jobDirectory,'job-'+id+'.json');
  const deferFile=(id:string)=>path.join(config.jobDirectory,'deferred-'+id+'.json');
  // Revisit old deferred items after newcomers. Permanent blockers cannot starve
  // a later batch when the service wakes repeatedly.
  const retryOrder=(id:string)=>{try{return regular<{checkedAt:string}>(deferFile(id),8192).checkedAt||'';}catch{return '';}};
  const candidates=merged.filter(a=>{if(fs.existsSync(jobFile(a.id))){report.alreadyQueued++;return false;}return true;})
    .map(a=>({a,last:retryOrder(a.id)})).sort((a,b)=>a.last.localeCompare(b.last)||a.a.requestedAt.localeCompare(b.a.requestedAt)||a.a.id.localeCompare(b.a.id));
  if(!candidates.length)return report;
  const boards=readPortfolioSnapshot(config.snapshotFile),triage=readTicketTriage(config.snapshotFile);
  const existingJobs=fs.readdirSync(config.jobDirectory,{withFileTypes:true}).filter(e=>e.isFile()&&/^job-[a-f0-9-]{36}\.json$/i.test(e.name)).map(e=>regular<ExecutionJobSpec>(path.join(config.jobDirectory,e.name),128*1024));
  let freeProviderOffline=false;
  if(config.capacityFile&&fs.existsSync(config.capacityFile)){try{const p=readProviderCapacity(config.capacityFile).filter(p=>/\bdevin\b/i.test(p.name)&&!/\b(?:cloud|max|enterprise)\b/i.test(p.name));freeProviderOffline=p.length>0&&p.every(p=>p.status==='offline');}catch{/* Unknown is not entitlement. */}}
  const defer=(action:StoredAction,reason:string)=>{writeAtomic(deferFile(action.id),{schemaVersion:1,id:action.id,state:'deferred',reason:reason.slice(0,1000),checkedAt:new Date().toISOString()});report.deferred++;};
  for(const {a:action} of candidates.slice(0,MAX_PER_RUN)){
    report.considered++;
    try{
      if(selectedAgent(action)!=='devin-cli'){defer(action,'Only the free local Devin lane may be queued. Other providers need a separately verified execution policy.');continue;}
      let verified:ReturnType<typeof verifiedPublication>,direct:DirectTicketResult|undefined,feedback:VerifiedOwnerFeedback|undefined;try{if(action.publicationLane==='direct'){const v=verifiedDirect(action,config,store.all());direct=v?.receipt;feedback=v?.feedback;}else verified=verifiedPublication(action,config,reviewDir);}catch{/* generic deferral avoids logging private data */}
      if(!verified&&!direct){defer(action,'Assignment publication or protected direct receipt, owner request and exact queued mutation could not be cross-verified.');continue;}
      const boardMatches=boards.filter(b=>b.repository===action.repository&&b.board===action.project);
      if(boardMatches.length!==1){defer(action,'Ticket repository is not uniquely registered in the current portfolio.');continue;}
      const board=boardMatches[0],ticketMatches=board.tickets?.filter(t=>board.ticketRoot+'/'+t.ticketPath===action.ticketPath)||[];
      if(ticketMatches.length!==1||!ticketMatches[0].detailKey){defer(action,'Ticket is not uniquely present with a verified detail in the current snapshot.');continue;}
      const ticket=ticketMatches[0];let detail:TicketDetail;
      try{detail=readTicketDetail(config.snapshotFile,ticket.detailKey!).detail;}catch{defer(action,'Current exact ticket detail is unavailable. Wait for portfolio synchronization.');continue;}
      const conflict=existingJobs.some(j=>j.repository===action.repository&&j.ticketPath===action.ticketPath)||statusConflict(store.all(),action);
      const eligibility=evaluateJobIntake({action,board,ticket,detail,triage,review:verified?.review,direct,feedback,conflict,freeProviderOffline});
      if(!eligibility.allowed){defer(action,eligibility.reason);continue;}
      const review=verified?.review;
      const assignment:ExecutionAssignmentEvidence=direct?{kind:'direct',requestedBlobSha:direct.requestedBlobSha,beforeBlobSha:direct.beforeBlobSha!,afterBlobSha:direct.afterBlobSha!,baseSha:direct.baseSha!,commitSha:direct.commitSha!,checkedAt:direct.checkedAt,...feedback?{ownerFeedback:feedback}:{}}:{publicationUrl:verified!.publication.url!,headSha:review!.headSha!,baseSha:review!.baseSha!,mergeSha:review!.mergeSha!,reviewSessionId:review!.reviewSessionId!};
      const spec:ExecutionJobSpec={schemaVersion:1,id:action.id,actionId:action.id,state:'queued',project:action.project,repository:action.repository,ticketPath:action.ticketPath,ticketId:ticket.id,title:ticket.title,revision:detail.revision,blobSha:detail.blobSha,baseBranch:board.repoStatus!.defaultBranch,provider:'devin-cli',model:'swe-2-1-medium',requiresLiveFreeEntitlement:true,objective:eligibility.objective,acceptanceCriteria:eligibility.acceptanceCriteria,sourceMarkdown:detail.markdown,createdAt:new Date().toISOString(),assignment};
      if(writeAtomic(jobFile(action.id),spec,true)){existingJobs.push(spec);report.queued++;}else report.alreadyQueued++;
    }catch{report.errors++;}
  }
  return report;
}
