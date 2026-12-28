import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { TicketDetail } from './ticketDetails';
import { gitBlobMatches } from './ticketDetails';

export interface ReviewEvidenceConfig {
 schemaVersion:1;evidenceRoot:string;questionsDirectory:string;resultsDirectory:string;discussionDirectory:string;
 projects:Array<{repository:string;agents:string[]}>;
}
export interface ReviewAttachment {id:string;sourcePath:string;caption:string;mimeType:'image/png'|'image/jpeg'|'image/webp';size:number;sourceRevision:string;}
export interface ReviewEvidenceManifest {schemaVersion:1;repository:string;ticketPath:string;ticketBlobSha:string;ticketId:string;revision:string;checkedAt:string;attachments:ReviewAttachment[];}
export interface ReviewQuestion {schemaVersion:1;id:string;repository:string;project:string;ticketId:string;ticketPath:string;ticketBlobSha:string;revision:string;agent:string;question:string;requestedAt:string;}
export interface ReviewQuestionResult {schemaVersion:1;id:string;state:'sent'|'blocked';checkedAt:string;messagePath?:string;messageBlobSha?:string;commitSha?:string;}
export interface ReviewDiscussion {schemaVersion:1;repository:string;ticketPath:string;ticketBlobSha:string;messages:Array<{direction:'to-agent'|'from-agent';text:string;at:string;state?:string}>;}
type Message=ReviewDiscussion['messages'][number];
export interface ReviewEvidenceView {available:boolean;attachments:Array<ReviewAttachment&{url:string}>;discussion:Message[];questionEnabled:boolean;}
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const repo=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)&&v.split('/').every(x=>x!=='.'&&x!=='..');
const agent=(v:unknown):v is string=>typeof v==='string'&&/^[a-z0-9][a-z0-9_-]{0,49}$/.test(v);
const stamp=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&v.length<=80;
const sensitive=/(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|cfat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{18,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_ -]?key|client[_ -]?secret|password|access[_ -]?token)\s*[:=]\s*["'][^"'\r\n]{12,}["'])/i;
const validPath=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=250&&v.split('/').every(s=>/^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(s)&&!s.includes('..')&&!/[. ]$/.test(s))&&!/(?:^|\/)(?:secrets?|credentials?|private[-_]?keys?|node_modules|\.git)(?:\/|[._-]|$)/i.test(v);
export function reviewIdentity(repository:string,ticketPath:string,ticketBlobSha:string):string {
 if(!repo(repository)||!validPath(ticketPath)||!ticketPath.endsWith('.md')||!sha(ticketBlobSha))throw new Error('Invalid ticket review identity');
 return createHash('sha256').update(JSON.stringify([repository,ticketPath,ticketBlobSha])).digest('hex');
}
function regular<T>(file:string,limit:number,rootOwned=false):T {
 const st=fs.lstatSync(file);if(!st.isFile()||st.size>limit||(process.platform==='linux'&&((st.mode&0o022)!==0||(rootOwned&&st.uid!==0))))throw new Error('Invalid protected review record');return JSON.parse(fs.readFileSync(file,'utf8')) as T;
}
function dir(p:string,rootOwned=false){const st=fs.lstatSync(p);if(!path.isAbsolute(p)||!st.isDirectory()||(process.platform==='linux'&&((st.mode&0o022)!==0||(rootOwned&&st.uid!==0))))throw new Error('Invalid protected review directory');}
function safeText(v:unknown,chars:number,bytes:number){return typeof v==='string'&&v.length>0&&v.length<=chars&&Buffer.byteLength(v)<=bytes&&!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(v)&&!sensitive.test(v);}
export function readReviewEvidenceConfig(file:string):ReviewEvidenceConfig {
 const cfg=regular<ReviewEvidenceConfig>(file,32*1024,true);if(cfg.schemaVersion!==1||!Array.isArray(cfg.projects)||cfg.projects.length>50||cfg.projects.some(p=>!repo(p.repository)||!Array.isArray(p.agents)||p.agents.length<1||p.agents.length>20||p.agents.some(a=>!agent(a)))||new Set(cfg.projects.map(p=>p.repository)).size!==cfg.projects.length)throw new Error('Invalid review evidence config');
 const dirs=[cfg.evidenceRoot,cfg.questionsDirectory,cfg.resultsDirectory,cfg.discussionDirectory];if(new Set(dirs.map(p=>path.resolve(p))).size!==4)throw new Error('Distinct review directories required');
 dir(cfg.evidenceRoot,true);dir(path.join(cfg.evidenceRoot,'manifests'),true);dir(path.join(cfg.evidenceRoot,'blobs'),true);dir(cfg.questionsDirectory);dir(cfg.resultsDirectory,true);dir(cfg.discussionDirectory,true);
 return cfg;
}
function verifyDetail(detail:TicketDetail){if(!gitBlobMatches(detail.markdown,detail.blobSha)||!digest(detail.key)||!sha(detail.revision))throw new Error('Ticket detail is not verified');return reviewIdentity(detail.repository,detail.ticketPath,detail.blobSha);}
function validAttachment(a:any):a is ReviewAttachment {
 return !!a&&digest(a.id)&&validPath(a.sourcePath)&&/\.(?:png|jpe?g|webp)$/i.test(a.sourcePath)&&safeText(a.caption,250,1000)&&['image/png','image/jpeg','image/webp'].includes(a.mimeType)&&Number.isSafeInteger(a.size)&&a.size>0&&a.size<=12*1024*1024&&sha(a.sourceRevision);
}
function getManifest(cfg:ReviewEvidenceConfig,detail:TicketDetail):ReviewEvidenceManifest|undefined {
 const key=verifyDetail(detail),file=path.join(cfg.evidenceRoot,'manifests','review-'+key+'.json');if(!fs.existsSync(file))return undefined;
 const m=regular<ReviewEvidenceManifest>(file,64*1024,true);
 if(m.schemaVersion!==1||m.repository!==detail.repository||m.ticketPath!==detail.ticketPath||m.ticketBlobSha!==detail.blobSha||!stamp(m.checkedAt)||!sha(m.revision)||!Array.isArray(m.attachments)||m.attachments.length>12||m.attachments.some(a=>!validAttachment(a))||new Set(m.attachments.map(a=>a.id)).size!==m.attachments.length||m.attachments.reduce((s,a)=>s+a.size,0)>80*1024*1024)throw new Error('Invalid review evidence manifest');
 return m;
}
function signature(b:Buffer,mime:string){return mime==='image/png'?b.length>=24&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.subarray(12,16).toString()==='IHDR':mime==='image/jpeg'?b.length>=4&&b[0]===255&&b[1]===216&&b[2]===255:mime==='image/webp'?b.length>=12&&b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP':false;}
export function readReviewAttachment(cfg:ReviewEvidenceConfig,detail:TicketDetail,id:string):{bytes:Buffer;mimeType:string}|undefined{
 if(!digest(id))return undefined;const manifest=getManifest(cfg,detail),a=manifest?.attachments.find(x=>x.id===id);if(!a)return undefined;
 const file=path.join(cfg.evidenceRoot,'blobs',a.id),st=fs.lstatSync(file);
 if(!st.isFile()||st.size!==a.size||st.size>12*1024*1024||(process.platform==='linux'&&(st.uid!==0||(st.mode&0o022)!==0)))throw new Error('Review attachment bytes unavailable');
 const bytes=fs.readFileSync(file);if(createHash('sha256').update(bytes).digest('hex')!==a.id||!signature(bytes,a.mimeType))throw new Error('Review attachment digest or MIME mismatch');return {bytes,mimeType:a.mimeType};
}
export function questionAllowed(cfg:ReviewEvidenceConfig,detail:TicketDetail,ticket:{assignee?:string|null;column:string;status:string},writeEnabled:boolean){
 return !!writeEnabled&&!['completed','done','complete'].includes(ticket.column.trim().toLowerCase())&&!['completed','done','complete'].includes(ticket.status.trim().toLowerCase())&&agent(ticket.assignee)&&cfg.projects.some(p=>p.repository===detail.repository&&p.agents.includes(ticket.assignee as string));
}
function questionFiles(cfg:ReviewEvidenceConfig){
 return fs.readdirSync(cfg.questionsDirectory,{withFileTypes:true}).filter(x=>x.isFile()&&/^question-[a-f0-9-]{36}\.json$/i.test(x.name)).slice(-500);
}
export function readReviewQuestion(file:string):ReviewQuestion{
 const q=regular<ReviewQuestion>(file,16*1024);
 if(q.schemaVersion!==1||!uuid(q.id)||!repo(q.repository)||!validPath(q.ticketPath)||!q.ticketPath.endsWith('.md')||!sha(q.ticketBlobSha)||!sha(q.revision)||!stamp(q.requestedAt)||!agent(q.agent)||!safeText(q.question,2000,8192)||typeof q.ticketId!=='string'||q.ticketId.length>100||!/^[A-Za-z0-9_.-]+$/.test(q.ticketId)||typeof q.project!=='string'||q.project.length>150)throw new Error('Invalid review question');
 return q;
}
export function requestReviewQuestion(cfg:ReviewEvidenceConfig,detail:TicketDetail,ticket:{id:string;assignee?:string|null;column:string;status:string},project:string,writeEnabled:boolean,body:any):{id:string;state:'queued'}{
 verifyDetail(detail);if(!questionAllowed(cfg,detail,ticket,writeEnabled)||!body||typeof body.question!=='string'||body.blobSha!==detail.blobSha||!safeText(body.question.trim(),2000,8192)||!agent(ticket.assignee)||!safeText(ticket.id,100,200)||!/^[A-Za-z0-9_.-]+$/.test(ticket.id))throw new Error('Invalid or stale review question');
 const q:ReviewQuestion={schemaVersion:1,id:randomUUID(),repository:detail.repository,project,ticketId:ticket.id,ticketPath:detail.ticketPath,ticketBlobSha:detail.blobSha,revision:detail.revision,agent:ticket.assignee,question:body.question.trim(),requestedAt:new Date().toISOString()};
 const file=path.join(cfg.questionsDirectory,'question-'+q.id+'.json');fs.writeFileSync(file,JSON.stringify(q),{mode:0o640,flag:'wx'});
 return {id:q.id,state:'queued'};
}
export function readReviewEvidence(cfg:ReviewEvidenceConfig,detail:TicketDetail,ticket:{assignee?:string|null;column:string;status:string},writeEnabled:boolean):ReviewEvidenceView{
 const key=verifyDetail(detail),manifest=getManifest(cfg,detail);
 const discussion:Message[]=[];
 const file=path.join(cfg.discussionDirectory,'discussion-'+key+'.json');
 if(fs.existsSync(file)){
  const d=regular<ReviewDiscussion>(file,128*1024,true);
  if(d.schemaVersion!==1||d.repository!==detail.repository||d.ticketPath!==detail.ticketPath||d.ticketBlobSha!==detail.blobSha||!Array.isArray(d.messages)||d.messages.length>40)throw new Error('Invalid protected review discussion');
  for(const m of d.messages)if(m&&['to-agent','from-agent'].includes(m.direction)&&stamp(m.at)&&safeText(m.text,10000,16000))discussion.push({direction:m.direction,text:m.text,at:m.at,state:m.direction==='from-agent'?'received':'sent'});
 }
 for(const ent of questionFiles(cfg)){
  try{
   const q=readReviewQuestion(path.join(cfg.questionsDirectory,ent.name));
   if(q.repository!==detail.repository||q.ticketPath!==detail.ticketPath||q.ticketBlobSha!==detail.blobSha)continue;
   let state='queued';const resultFile=path.join(cfg.resultsDirectory,'question-result-'+q.id+'.json');
   if(fs.existsSync(resultFile)){
    const r=regular<ReviewQuestionResult>(resultFile,8192,true);if(r.id===q.id&&r.schemaVersion===1&&['sent','blocked'].includes(r.state)&&stamp(r.checkedAt))state=r.state;
   }
   discussion.push({direction:'to-agent',text:q.question,at:q.requestedAt,state});
  }catch{/* malformed unrelated receipt never leaks */}
 }
 return {available:!!manifest,attachments:(manifest?.attachments||[]).map(a=>({...a,url:'/api/tickets/'+detail.key+'/review-attachments/'+a.id})),discussion:discussion.sort((a,b)=>a.at.localeCompare(b.at)).slice(-40),questionEnabled:questionAllowed(cfg,detail,ticket,writeEnabled)};
}
