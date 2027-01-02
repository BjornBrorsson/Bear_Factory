import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { FactoryDraft } from './factoryControl';
import { TicketParser } from '../../ticketParser';
import type { TicketAction } from './ticketActions';

export interface TicketPublishProject {name:string;repository:string;credentialFile:string;ticketRoot?:string;writeEnabled?:boolean;}
export interface TicketPublishConfig {schemaVersion:1;projects:TicketPublishProject[];queue:string;results:string;}
export interface TicketPublishJob {id:string;project:string;repository:string;title:string;markdown:string;requestedAt:string;mutation?:{kind:"comment"|"assign";ticketPath:string;blobSha:string;value:string};}
export interface TicketPublishResult {id:string;state:'published'|'failed';completedAt:string;url?:string;message?:string;}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const safeRepo=(v:unknown):v is string=>typeof v==='string'&&/^[\w.-]+\/[\w.-]+$/.test(v)&&v.split('/').every(p=>p!=='.'&&p!=='..');
const safePath=(v:unknown):v is string=>typeof v==='string'&&v.length<=200&&v.split('/').every(p=>/^[\w .-]+$/.test(p)&&p!=='.'&&p!=='..'&&!p.startsWith('.'));
const file=(dir:string,id:string)=>{if(!uuid(id))throw new Error('Invalid job ID');return path.join(dir,'publish-'+id.toLowerCase()+'.json')};
function atomic(file:string,value:unknown){const tmp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o640});fs.renameSync(tmp,file)}
function read<T>(file:string):T{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>65536)throw new Error('Invalid publish file');return JSON.parse(fs.readFileSync(file,'utf8')) as T}
export class TicketPublishQueue {
  constructor(private readonly queue:string,private readonly results:string){}
  enqueue(draft:FactoryDraft,repository:string):TicketPublishJob {
    if(draft.state!=='draft'||!uuid(draft.id)||!safeRepo(repository))throw new Error('Unpublishable draft');
    const destination=file(this.queue,draft.id);
    if(fs.existsSync(destination))return read<TicketPublishJob>(destination);
    const job={id:draft.id,project:draft.project,repository,title:draft.title,markdown:draft.markdown,requestedAt:new Date().toISOString()};
    const tmp=destination+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(job),{mode:0o640,flag:'wx'});
    try{fs.chmodSync(tmp,0o640);fs.linkSync(tmp,destination)}catch(e:any){if(e.code!=='EEXIST')throw e;return read<TicketPublishJob>(destination)}finally{fs.unlinkSync(tmp)}return job;
  }
  enqueueMutation(action:TicketAction,title:string):TicketPublishJob {
    if(!uuid(action.id)||!safeRepo(action.repository)||!safePath(action.ticketPath)||!action.ticketPath.endsWith('.md')||!['comment','assign'].includes(action.kind)||!(/^[a-f0-9]{40}$/i.test(action.blobSha)))throw new Error('Invalid ticket mutation');
    const destination=file(this.queue,action.id);
    if(fs.existsSync(destination))return read<TicketPublishJob>(destination);
    const job:TicketPublishJob={id:action.id,project:action.project,repository:action.repository,title,markdown:'',requestedAt:action.requestedAt,mutation:{kind:action.kind,ticketPath:action.ticketPath,blobSha:action.blobSha,value:action.value}};
    const tmp=destination+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(job),{mode:0o640,flag:'wx'});
    try{fs.chmodSync(tmp,0o640);fs.linkSync(tmp,destination)}catch(e:any){if(e.code!=='EEXIST')throw e;return read<TicketPublishJob>(destination)}finally{fs.unlinkSync(tmp)}return job;
  }
  status(id:string):{state:string;url?:string;message?:string}|undefined{
    const result=file(this.results,id);if(fs.existsSync(result)){
      const r=read<TicketPublishResult>(result);
      const review=path.join(path.dirname(this.results),'review-results','review-'+id.toLowerCase()+'.json');
      if(fs.existsSync(review)){try{const v=read<{state:string;message?:string}>(review);return {state:v.state,url:r.url,message:v.message}}catch{/* review record unavailable */}}
      return {state:r.state,url:r.url,message:r.message};
    }return fs.existsSync(file(this.queue,id))?{state:'queued'}:undefined;
  }
}
export class GitHubError extends Error{constructor(readonly status:number,readonly reason?:string,readonly retryAt?:number){super('GitHub API status '+status)}}
/** When GitHub accepts requests again, if it refused one because a request limit is used up. */
export function limitEnds(status:number,headers:Pick<Headers,'get'>,now=Date.now()):number|undefined{
  if(status!==403&&status!==429)return undefined;
  const after=Number(headers.get('retry-after')),reset=Number(headers.get('x-ratelimit-reset'));
  const at=after>0?now+after*1000:headers.get('x-ratelimit-remaining')==='0'&&reset>0?reset*1000:status===429?now+60000:undefined;
  return at&&Math.min(Math.max(at,now+10000),now+65*60000);
}
export type GitHubRequest=(repository:string,token:string,method:string,suffix:string,body?:unknown)=>Promise<any>;
export async function github(repository:string,token:string,method:string,suffix:string,body?:unknown):Promise<any>{
  const r=await fetch('https://api.github.com/repos/'+repository+suffix,{method,headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'agentic-kanban-factory','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!r.ok)throw new GitHubError(r.status,undefined,limitEnds(r.status,r.headers));return r.json();
}
export function credential(project:TicketPublishProject){const s=fs.lstatSync(project.credentialFile);if(!s.isFile()||(process.platform!=='win32'&&(s.mode&0o077)!==0))throw new Error('Publisher credential unavailable');const token=fs.readFileSync(project.credentialFile,'utf8').trim();if(!token||/[\r\n]/.test(token))throw new Error('Publisher credential unavailable');return token}
function validUrl(url:unknown,repo:string):url is string{return typeof url==='string'&&url.startsWith('https://github.com/'+repo+'/pull/')&&/^\d+$/.test(url.slice(('https://github.com/'+repo+'/pull/').length))}
/** Derive a single owner-authorized Markdown change from an exact current base. */
export async function expectedTicketChange(job:TicketPublishJob,project:TicketPublishProject,baseSha:string,query:(method:string,suffix:string,body?:unknown)=>Promise<any>):Promise<{ticketPath:string;markdown:string;original:string|null;ticketId:string}> {
  const root=project.ticketRoot||'Tickets';
  if(project.writeEnabled!==true||!uuid(job.id)||job.project!==project.name||job.repository!==project.repository||!safeRepo(project.repository)||!safePath(root)||typeof job.title!=='string'||!job.title.trim()||job.title.length>140||typeof job.markdown!=='string'||job.markdown.length>15000||typeof job.requestedAt!=='string'||!Number.isFinite(Date.parse(job.requestedAt))||!/^[a-f0-9]{40}$/i.test(baseSha))throw new Error('Invalid or unapproved publication');
  const ticketId='FAC-'+parseInt(job.id.replace(/-/g,'').slice(0,12),16).toString();
  const slug=job.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,70)||'ticket';
  let ticketPath=root+'/Backlog/'+ticketId+'_'+slug+'.md';
  let markdown=job.markdown.replace(/^# [^\r\n]+/,'# '+ticketId+' - '+job.title.replace(/[\r\n]/g,' '));let original:string|null=null;
  if(job.mutation){
    const m=job.mutation;
    if(!safePath(m.ticketPath)||!m.ticketPath.startsWith(root+'/')||!m.ticketPath.endsWith('.md')||!/^[a-f0-9]{40}$/i.test(m.blobSha)||typeof m.value!=='string'||!m.value.trim()||m.value.length>4000)throw new Error('Invalid or out-of-scope ticket mutation');
    ticketPath=m.ticketPath;const encoded=ticketPath.split('/').map(encodeURIComponent).join('/');
    const current=await query('GET','/contents/'+encoded+'?ref='+encodeURIComponent(baseSha));
    if(current.sha!==m.blobSha||current.encoding!=='base64'||typeof current.content!=='string'||current.content.length>1024*1024)throw new Error('Ticket changed after request; refresh and retry');
    original=Buffer.from(current.content,'base64').toString('utf8');
    if(m.kind==='comment')markdown=original.trimEnd()+'\n\n## Factory comment ('+job.requestedAt.replace(/[\r\n]/g,'')+')\n\n'+m.value+'\n';
    else if(m.kind==='assign'&&['devin-cli','devin-cloud','claude-code','antigravity','codex','orchestrator'].includes(m.value))markdown=TicketParser.updateTicketAssignee(original,m.value);
    else throw new Error('Unregistered mutation');
    if(markdown===original)throw new Error('Ticket already has the requested assignment');
  }
  return {ticketPath,markdown,original,ticketId};
}
/** Only create an isolated ticket branch + a PR. Never update default branch, merge, or modify existing content. */
export async function publishTicket(job:TicketPublishJob,project:TicketPublishProject,request:GitHubRequest=github,tokenOverride?:string):Promise<string>{
  const root=project.ticketRoot||'Tickets';
  if(project.writeEnabled!==true||!uuid(job.id)||job.project!==project.name||job.repository!==project.repository||!safeRepo(project.repository)||!safePath(root)||typeof job.title!=='string'||job.title.length>140||typeof job.markdown!=='string'||job.markdown.length>15000)throw new Error('Invalid or unapproved publication');
  const token=tokenOverride??credential(project),repo=project.repository,owner=repo.split('/')[0],branch='factory/ticket-'+job.id.toLowerCase();
  const query=(method:string,suffix:string,body?:unknown)=>request(repo,token,method,suffix,body);
  const info=await query('GET','');if(info.private!==true)throw new Error('Public or unverified repository cannot publish private Factory tickets');const base=info.default_branch;
  if(typeof base!=='string'||!base||base===branch)throw new Error('Invalid repository default branch');
  const prs=await query('GET','/pulls?state=all&head='+encodeURIComponent(owner+':'+branch));
  if(!Array.isArray(prs))throw new Error('Unable to verify existing pull requests');
  if(prs.length){const prior=prs.find((p:any)=>p.head?.ref===branch&&p.base?.ref===base);if(!prior||!validUrl(prior.html_url,repo))throw new Error('Existing PR could not be verified');return prior.html_url;}
  const baseRef=await query('GET','/git/ref/heads/'+encodeURIComponent(base));const sha=baseRef.object?.sha;
  if(typeof sha!=='string'||!/^[a-f0-9]{40}$/i.test(sha))throw new Error('Invalid base revision');
  const {ticketPath,markdown:md,ticketId}=await expectedTicketChange(job,project,sha,query);
  let existingRef:any;
  try{existingRef=await query('GET','/git/ref/heads/'+encodeURIComponent(branch))}catch(e){if(!(e instanceof GitHubError)||e.status!==404)throw e;}
  if(!existingRef){await query('POST','/git/refs',{ref:'refs/heads/'+branch,sha});}
  const encoded=ticketPath.split('/').map(encodeURIComponent).join('/');
  let existing:any;try{existing=await query('GET','/contents/'+encoded+'?ref='+encodeURIComponent(branch))}catch(e){if(!(e instanceof GitHubError)||e.status!==404)throw e;}
  if(existing){
    if(existing.encoding!=='base64'||typeof existing.content!=='string')throw new Error('Existing ticket content invalid');
    if(Buffer.from(existing.content,'base64').toString('utf8')!==md){
      if(!job.mutation||existing.sha!==job.mutation.blobSha||(existingRef&&existingRef.object?.sha!==sha))throw new Error('Existing ticket differs; refusing overwrite');
      await query('PUT','/contents/'+encoded,{message:'Update ticket '+job.mutation.kind,content:Buffer.from(md).toString('base64'),branch,sha:existing.sha});
    }
  } else {
    if(job.mutation)throw new Error('Existing ticket missing from isolated branch');
    if(existingRef&&existingRef.object?.sha!==sha)throw new Error('Existing branch changed; review manually');await query('PUT','/contents/'+encoded,{message:'Add '+ticketId+' ticket',content:Buffer.from(md).toString('base64'),branch});
  }
  const pr=await query('POST','/pulls',{title:job.mutation?'Ticket '+job.mutation.kind+': '+job.title:'Add '+ticketId+': '+job.title,head:branch,base,body:job.mutation?'Owner-requested Factory ticket '+job.mutation.kind+'. Updates one existing Markdown ticket; no automatic merge.':'Created from a reviewed Factory ticket draft. Adds one backlog Markdown file; no automatic merge.'});
  if(!validUrl(pr.html_url,repo))throw new Error('PR URL could not be verified');return pr.html_url;
}
export async function processPublishQueue(config:TicketPublishConfig):Promise<number>{
  if(config.schemaVersion!==1||!Array.isArray(config.projects)||config.projects.length>50||!path.isAbsolute(config.queue)||!path.isAbsolute(config.results)||config.queue===config.results)throw new Error('Invalid publisher config');
  let processed=0;
  for(const entry of fs.readdirSync(config.queue,{withFileTypes:true}).filter(e=>e.isFile()&&/^publish-[a-f0-9-]{36}\.json$/i.test(e.name)).sort((a,b)=>a.name.localeCompare(b.name))){
    const id=entry.name.slice(8,-5);if(!uuid(id)||fs.existsSync(file(config.results,id)))continue;
    try{const job=read<TicketPublishJob>(path.join(config.queue,entry.name));const project=config.projects.find(p=>p.name===job.project&&p.repository===job.repository);if(job.id!==id||!project)throw new Error('Ticket outside approved projects');const url=await publishTicket(job,project);atomic(file(config.results,id),{id,state:'published',url,completedAt:new Date().toISOString()});}
    catch(e){atomic(file(config.results,id),{id,state:'failed',message:e instanceof GitHubError?'GitHub API status '+e.status:'Publication paused; verify configuration and branch manually.',completedAt:new Date().toISOString()});}
    processed++;if(processed>=10)break;
  }return processed;
}