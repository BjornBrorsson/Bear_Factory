import * as fs from 'fs';
import * as path from 'path';
import {createHash,randomUUID} from 'crypto';
import {TicketPublishProject,credential,github,GitHubError} from '../dashboard/ticketPublisher';
import {readPortfolioSnapshot} from '../dashboard/portfolioSnapshot';
import {readTicketDetail,gitBlobMatches} from '../dashboard/ticketDetails';
import {readReviewQuestion,ReviewQuestion,ReviewQuestionResult,ReviewDiscussion,reviewIdentity} from '../dashboard/reviewEvidenceStore';
import {TicketParser} from '../../ticketParser';

interface QuestionProject extends TicketPublishProject {repositoryId:number;agents:string[];ownerRecipient?:string;}
export interface ReviewQuestionConfig {schemaVersion:1;enabled:boolean;snapshotFile:string;questionsDirectory:string;resultsDirectory:string;discussionDirectory:string;projects:QuestionProject[];}
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
const agent=(v:unknown):v is string=>typeof v==='string'&&/^[a-z0-9][a-z0-9_-]{0,49}$/.test(v);
const sensitive=/(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|cfat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{18,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_ -]?key|client[_ -]?secret|password|access[_ -]?token)\s*[:=]\s*["'][^"'\r\n]{12,}["'])/i;
const blob=(s:string)=>createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
const enc=(s:string)=>s.split('/').map(encodeURIComponent).join('/');
const now=()=>new Date().toISOString();
type Request=(method:'GET'|'PUT',suffix:string,body?:unknown)=>Promise<any>;
function status(id:string,state:ReviewQuestionResult['state'],extra:Partial<ReviewQuestionResult>={}):ReviewQuestionResult{return {schemaVersion:1,id,state,checkedAt:now(),...extra};}
function decode(x:any,max=128*1024):string{
 if(x?.type!=='file'||x.encoding!=='base64'||!sha(x.sha)||typeof x.content!=='string'||x.content.length>Math.ceil(max/3)*4+1024)throw new Error('Review file invalid');
 const bytes=Buffer.from(x.content,'base64'),text=bytes.toString('utf8');if(bytes.length>max||!Buffer.from(text,'utf8').equals(bytes)||blob(text)!==x.sha)throw new Error('Review file digest mismatch');return text;
}
function ownerRecipient(project:QuestionProject):string{const recipient=project.ownerRecipient??'owner';if(!agent(recipient))throw Error('Invalid configured owner recipient');return recipient;}
function message(q:ReviewQuestion,recipient:string){
 const quote=q.question.split('\n').map(s=>'> '+s).join('\n');
 return '# Review clarification: '+q.ticketId+'\n\nThe owner asked the following question while reviewing the ticket. This is a question, not approval, a request to merge or authorization to change code/assets.\n\n'+quote+'\n\nPlease reply with a short answer in a new Markdown message to MessageBoard/DIRECT_MESSAGES/'+recipient+'/ containing '+q.ticketId+' and request '+q.id+' in the filename or body. If images are relevant, attach explicit repository-relative PNG/JPEG/WebP links in the reply and in the ticket review evidence section. Keep the ticket status unchanged until the owner decides.\n\n— Factory, '+q.requestedAt+'\n';
}
function dmName(q:ReviewQuestion){const date=q.requestedAt.slice(0,19).replace(/[-:T]/g,'');return 'MessageBoard/DIRECT_MESSAGES/'+q.agent+'/'+date+'_from_factory_'+q.ticketId+'_'+q.id+'.md';}
export async function publishReviewQuestion(q:ReviewQuestion,project:QuestionProject,request:Request):Promise<ReviewQuestionResult>{
 try{
  if(!uuid(q.id)||q.repository!==project.repository||q.project!==project.name||project.writeEnabled!==true||!agent(q.agent)||!project.agents.includes(q.agent)||!sha(q.ticketBlobSha)||typeof q.ticketId!=='string'||!/^[A-Za-z0-9_.-]{1,100}$/.test(q.ticketId)||typeof q.question!=='string'||q.question.length>2000||Buffer.byteLength(q.question)>8192||sensitive.test(q.question)||!Number.isFinite(Date.parse(q.requestedAt))||!q.ticketPath.startsWith((project.ticketRoot||'Tickets')+'/'))throw Error('Invalid review question scope');
  const repo=await request('GET','');if(repo.private!==true||repo.archived!==false||repo.full_name!==q.repository||repo.id!==project.repositoryId||typeof repo.default_branch!=='string')throw Error('Unapproved private repo');
  const branch=repo.default_branch,ref=await request('GET','/git/ref/heads/'+encodeURIComponent(branch)),revision=ref.object?.sha;if(!sha(revision))throw Error('Unknown current branch');
  const current=await request('GET','/contents/'+enc(q.ticketPath)+'?ref='+revision),text=decode(current,128*1024);
  if(current.sha!==q.ticketBlobSha)throw Error('Ticket changed before sending question');
  const virtual=path.resolve('virtual-review'),relative=q.ticketPath.slice((project.ticketRoot||'Tickets').length+1),parsed=TicketParser.parse(path.resolve(virtual,relative),text,virtual,relative.split('/')[0],null);
  if(parsed.id!==q.ticketId||parsed.assignee!==q.agent||['completed','done','complete'].includes(parsed.status.trim().toLowerCase())||['completed','done','complete'].includes(relative.split('/')[0].toLowerCase()))throw Error('Ticket already completed or different assignee');
  const group=await request('GET','/contents/MessageBoard/DIRECT_MESSAGES/'+q.agent+'?ref='+revision);if(!Array.isArray(group))throw Error('Agent recipient folder not confirmed');
  const target=dmName(q),body=message(q,ownerRecipient(project)),expected=blob(body);
  try{
   const existing=await request('GET','/contents/'+enc(target)+'?ref='+encodeURIComponent(branch));
   if(existing.sha!==expected||decode(existing,32*1024)!==body)throw Error('Existing review message differs');
   return status(q.id,'sent',{messagePath:target,messageBlobSha:expected});
  }catch(e){if(!(e instanceof GitHubError)||e.status!==404)throw e;}
  const sent=await request('PUT','/contents/'+enc(target),{message:'MessageBoard: review question for '+q.ticketId,branch,content:Buffer.from(body).toString('base64')});
  if(sent.content?.sha!==expected||!sha(sent.commit?.sha))throw Error('GitHub did not verify exact review communication');
  const check=await request('GET','/contents/'+enc(target)+'?ref='+sent.commit.sha);
  if(check.sha!==expected||decode(check,32*1024)!==body)throw Error('Review question publication mismatch');
  return status(q.id,'sent',{messagePath:target,messageBlobSha:expected,commitSha:sent.commit.sha});
 }catch{return status(q.id,'blocked');}
}
function dir(p:string,root=false){const s=fs.lstatSync(p);if(!path.isAbsolute(p)||!s.isDirectory()||(s.mode&0o022)!==0||(root&&s.uid!==0))throw Error('Review question directory invalid');}
function write(file:string,obj:unknown){const t=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(t,JSON.stringify(obj),{mode:0o640,flag:'wx'});fs.renameSync(t,file);}
function record<T>(p:string,limit:number):T {const s=fs.lstatSync(p);if(!s.isFile()||s.size>limit||s.uid!==0||(s.mode&0o022)!==0)throw Error('Protected review result invalid');return JSON.parse(fs.readFileSync(p,'utf8')) as T;}
/** Scan only the owner's established DM directory for replies that explicitly name this
 * ticket/request. Store literal display-only text; do not execute any message instructions. */
async function syncReplies(q:ReviewQuestion,request:Request,config:ReviewQuestionConfig,recipient:string){
 const key=reviewIdentity(q.repository,q.ticketPath,q.ticketBlobSha),file=path.join(config.discussionDirectory,'discussion-'+key+'.json');
 if(fs.existsSync(file)&&Date.now()-fs.lstatSync(file).mtimeMs<5*60*1000)return;
 const info=await request('GET','');if(info.private!==true||info.full_name!==q.repository||typeof info.default_branch!=='string')throw Error('Review repo invalid');
 const branch=info.default_branch,ref=await request('GET','/git/ref/heads/'+encodeURIComponent(branch)),rev=ref.object?.sha;if(!sha(rev))throw Error('Review reply ref invalid');
 const inbox='MessageBoard/DIRECT_MESSAGES/'+recipient;let rows:any;
 try{rows=await request('GET','/contents/'+enc(inbox)+'?ref='+rev);}catch(e){if(e instanceof GitHubError&&e.status===404)return;throw e;}
 if(!Array.isArray(rows)||rows.length>300)return;
 const escaped=q.ticketId.replace(/[.*+?^{}$()|[\]\\]/g,'\\$&');
 const matched=rows.filter(x=>x.type==='file'&&typeof x.name==='string'&&x.name.endsWith('.md')&&x.name!=='.gitkeep'&&new RegExp('(^|[^A-Za-z0-9])'+escaped+'([^A-Za-z0-9]|$)','i').test(x.name)&&/^[A-Za-z0-9_. -]+\.md$/.test(x.name)&&x.path===inbox+'/'+x.name).slice(-20);
 const replies:ReviewDiscussion['messages']=[];
 for(const row of matched){
  try{
   const response=await request('GET','/contents/'+enc(row.path)+'?ref='+rev),text=decode(response,16000);
   if(response.sha!==row.sha||sensitive.test(text)||text.length>10000||/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text))continue;
   if(!text.includes(q.id)&&!new RegExp('(^|[^A-Za-z0-9])'+escaped+'([^A-Za-z0-9]|$)','i').test(text))continue;
   const at=typeof row.name==='string'?row.name.match(/^(\d{4})(\d{2})(\d{2})[-_]?(\d{2})(\d{2})/):null;
   const timestamp=at?at[1]+'-'+at[2]+'-'+at[3]+'T'+at[4]+':'+at[5]+':00Z':now();
   replies.push({direction:'from-agent',text,at:Number.isFinite(Date.parse(timestamp))?timestamp:now(),state:'received'});
  }catch{/* malformed unrelated response omitted */}
 }
 let keep:ReviewDiscussion['messages']=[];
 if(fs.existsSync(file)){const old=record<ReviewDiscussion>(file,128*1024);if(old.repository===q.repository&&old.ticketPath===q.ticketPath&&old.ticketBlobSha===q.ticketBlobSha&&Array.isArray(old.messages))keep=old.messages.filter(m=>m.direction==='to-agent');}
 write(file,{schemaVersion:1,repository:q.repository,ticketPath:q.ticketPath,ticketBlobSha:q.ticketBlobSha,messages:[...keep,...replies].slice(-40)});
}
export async function processReviewQuestions(config:ReviewQuestionConfig):Promise<{sent:number;blocked:number;polled:number}>{
 if(process.platform!=='linux'||process.getuid?.()!==0||config.schemaVersion!==1||config.enabled!==true||!Array.isArray(config.projects)||config.projects.length>50)throw Error('Review question publisher not enabled');
 dir(config.questionsDirectory);dir(config.resultsDirectory,true);dir(config.discussionDirectory,true);
 const report={sent:0,blocked:0,polled:0},files=fs.readdirSync(config.questionsDirectory,{withFileTypes:true}).filter(x=>x.isFile()&&/^question-[a-f0-9-]{36}\.json$/i.test(x.name)).slice(-500);
 for(const entry of files){
  const id=entry.name.slice(9,-5);if(!uuid(id))continue;
  const resultFile=path.join(config.resultsDirectory,'question-result-'+id+'.json');
  if(fs.existsSync(resultFile))continue;
  try{
   const q=readReviewQuestion(path.join(config.questionsDirectory,entry.name));if(q.id!==id)throw Error('Question identity mismatch');
   const board=readPortfolioSnapshot(config.snapshotFile).find(b=>b.repository===q.repository&&b.board===q.project),t=board?.tickets?.find(t=>board.ticketRoot+'/'+t.ticketPath===q.ticketPath&&t.blobSha===q.ticketBlobSha);
   if(!board||board.mode!=='tickets'||board.writeEnabled!==true||board.repoStatus?.private!==true||!t?.detailKey||t.assignee!==q.agent)throw Error('Ticket no longer registered or assigned');
   const detail=readTicketDetail(config.snapshotFile,t.detailKey).detail;if(!gitBlobMatches(detail.markdown,detail.blobSha))throw Error('Ticket details not verified');
   const p=config.projects.find(p=>p.repository===q.repository&&p.name===q.project&&p.agents.includes(q.agent));if(!p)throw Error('Unapproved recipient');
   const token=credential(p),res=await publishReviewQuestion(q,p,(method,suffix,body)=>github(p.repository,token,method,suffix,body));
   write(resultFile,res);if(res.state==='sent')report.sent++;else report.blocked++;
  }catch{write(resultFile,status(id,'blocked'));report.blocked++;}
  break;
 }
 for(const entry of files){
  if(report.polled>=3)break;
  const id=entry.name.slice(9,-5),resultFile=path.join(config.resultsDirectory,'question-result-'+id+'.json');if(!uuid(id)||!fs.existsSync(resultFile))continue;
  try{
   const result=record<ReviewQuestionResult>(resultFile,8192);if(result.state!=='sent'||result.id!==id)continue;
   const q=readReviewQuestion(path.join(config.questionsDirectory,entry.name));
   const key=reviewIdentity(q.repository,q.ticketPath,q.ticketBlobSha),discussion=path.join(config.discussionDirectory,'discussion-'+key+'.json');
   if(fs.existsSync(discussion)&&Date.now()-fs.lstatSync(discussion).mtimeMs<5*60*1000)continue;
   const p=config.projects.find(p=>p.repository===q.repository&&p.name===q.project&&p.agents.includes(q.agent));if(!p)continue;
   const token=credential(p);await syncReplies(q,(method,suffix,body)=>{if(method!=='GET')throw Error('Reply watcher read-only');return github(p.repository,token,method,suffix,body);},config,ownerRecipient(p));report.polled++;
  }catch{/* inaccessible or malformed replies never trigger automatic actions */}
 }
 return report;
}
