import * as fs from 'fs';
import * as path from 'path';
import { absolute, cleanText, digest, directory, exactObject, gitBlob, immutableWrite, isActor, isId, isPositiveInt, isRepo, isGitObjectId, listIds, loadConfig, MAX_COMMAND_BYTES, MAX_RESULT_BYTES, MAX_TTL_MS, parseJson, secureRead, validateCommand, verifyEnvelope, verifyResult, VerifiedCommand } from './controlBridge';
interface Actor {id:number;login:string}
export interface FetchConfig {
 repository:string;repositoryId:number;defaultBranch:string;actors:Actor[];credentialFile:string;spoolDir:string;resultDir:string;resultOwnerUid:number;spoolGid:number;
}
export function fetchConfig(input:unknown):FetchConfig{
 const v=exactObject(input,['repository','repositoryId','defaultBranch','actors','credentialFile','spoolDir','resultDir','resultOwnerUid','spoolGid']);
 if(!isRepo(v.repository)||!isPositiveInt(v.repositoryId)||typeof v.defaultBranch!=='string'||!/^[A-Za-z0-9._/-]{1,120}$/.test(v.defaultBranch)||v.defaultBranch.includes('..')||!Array.isArray(v.actors)||!v.actors.length||v.actors.length>12||!isPositiveInt(v.resultOwnerUid)||!isPositiveInt(v.spoolGid))throw Error('invalid-fetch-config');
 const actors=v.actors.map(x=>{const a=exactObject(x,['id','login']);if(!isPositiveInt(a.id)||!isActor(a.login))throw Error('invalid-actor');return {id:a.id,login:a.login}});
 const credentialFile=absolute(v.credentialFile),spoolDir=absolute(v.spoolDir),resultDir=absolute(v.resultDir);
 if(spoolDir===resultDir)throw Error('invalid-spool-layout');
 return {repository:v.repository,repositoryId:v.repositoryId,defaultBranch:v.defaultBranch,actors,credentialFile,spoolDir,resultDir,resultOwnerUid:v.resultOwnerUid,spoolGid:v.spoolGid};
}
interface ResponseData {status:number;value:any}
export interface BridgeGitHub {get(route:string,allowMissing?:boolean):Promise<ResponseData>;put(route:string,body:unknown):Promise<ResponseData>;issueEditProof(repository:string,number:number):Promise<any>}
export class GitHub implements BridgeGitHub {
 private requests=0;
 constructor(private readonly token:string,private readonly fetcher=fetch){}
 private async call(method:string,route:string,body?:unknown,allowMissing=false):Promise<ResponseData>{
  if(++this.requests>1500||(!route.startsWith('/repos/')&&route!=='/graphql')||route.includes('://'))throw Error('request-limit-or-route');
  const response=await this.fetcher('https://api.github.com'+route,{method,headers:{Authorization:'Bearer '+this.token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Factory-Control-Bridge','Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(20000),body:body===undefined?undefined:JSON.stringify(body)});
  if((response.status===404&&allowMissing)||([409,422].includes(response.status)&&method==='PUT'))return {status:response.status,value:null};
  if(!response.ok)throw Error('github-http-'+response.status);
  const reader=response.body?.getReader();if(!reader)throw Error('github-empty-response');
  const chunks:Uint8Array[]=[];let total=0;
  try{for(;;){const r=await reader.read();if(r.done)break;total+=r.value.length;if(total>4*1024*1024){await reader.cancel();throw Error('github-response-limit')}chunks.push(r.value)}}finally{reader.releaseLock()}
  return {status:response.status,value:parseJson(Buffer.concat(chunks),4*1024*1024)};
 }
 get(route:string,allowMissing=false){return this.call('GET',route,undefined,allowMissing)}
 put(route:string,body:unknown){return this.call('PUT',route,body)}
 async issueEditProof(repository:string,number:number){const [owner,name]=repository.split('/');const query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id number body createdAt updatedAt lastEditedAt editor{login} author{login} state}}}';const r=await this.call('POST','/graphql',{query,variables:{owner,name,number}});if(r.value?.errors?.length)throw Error('issue-edit-proof-unavailable');return r.value?.data?.repository?.issue;}
}
const actorMatch=(actor:any,allowed:Actor[])=>!!actor&&allowed.some(a=>actor.id===a.id&&typeof actor.login==='string'&&actor.login.toLowerCase()===a.login.toLowerCase());
export function checkRepository(raw:any,config:FetchConfig):void{
 if(!raw||raw.id!==config.repositoryId||raw.full_name?.toLowerCase()!==config.repository.toLowerCase()||raw.private!==true||raw.visibility!=='private'||raw.default_branch!==config.defaultBranch||raw.archived===true||raw.disabled===true)throw Error('private-repository-identity-failed');
}
function decodeContent(raw:any,expectedPath:string,expectedSha?:string,max=MAX_COMMAND_BYTES):Buffer{
 if(!raw||raw.type!=='file'||raw.path!==expectedPath||raw.encoding!=='base64'||!isGitObjectId(raw.sha)||(expectedSha&&raw.sha!==expectedSha)||typeof raw.size!=='number'||raw.size<1||raw.size>max||typeof raw.content!=='string'||raw.content.length>max*2)throw Error('invalid-github-content');
 const compact=raw.content.replace(/[\r\n]/g,'');if(!/^[A-Za-z0-9+/]+={0,2}$/.test(compact))throw Error('invalid-base64');
 const decoded=Buffer.from(compact,'base64');
 if(decoded.length!==raw.size||decoded.toString('base64')!==compact||gitBlob(decoded,raw.sha.length)!==raw.sha)throw Error('blob-integrity-failed');
 return decoded;
}
export function verifyIssue(issue:any,proof:any,config:FetchConfig,now:number):VerifiedCommand{
 // GitHub issue author is bound to the authenticated creator by GitHub. Unlike commit author fields,
 // it is not supplied by the caller. Reject PRs and any evidence of subsequent issue edits/activity.
 const title=typeof issue?.title==='string'?issue.title.match(/^Factory command ([0-9a-f-]{36})$/):null;
 if(!title||!isId(title[1])||issue.pull_request!==undefined||issue.state!=='open'||!isPositiveInt(issue.id)||!isPositiveInt(issue.number)||!actorMatch(issue.user,config.actors)||issue.created_at!==issue.updated_at||issue.comments!==0||typeof issue.body!=='string')throw Error('issue-provenance-failed');
 if(issue.repository_url!=='https://api.github.com/repos/'+config.repository||issue.url!=='https://api.github.com/repos/'+config.repository+'/issues/'+issue.number)throw Error('issue-repository-mismatch');
 if(!proof||typeof issue.node_id!=='string'||proof.id!==issue.node_id||proof.number!==issue.number||proof.body!==issue.body||proof.author?.login!==issue.user.login||proof.state!=='OPEN'||proof.lastEditedAt!==null||proof.editor!==null||Date.parse(proof.createdAt)!==Date.parse(issue.created_at)||Date.parse(proof.updatedAt)!==Date.parse(issue.updated_at))throw Error('issue-edit-proof-failed');
 const created=Date.parse(issue.created_at);if(!Number.isFinite(created)||created>now+120000||now-created>MAX_TTL_MS)throw Error('issue-expired');
 const raw=Buffer.from(issue.body,'utf8'),command=validateCommand(parseJson(raw,MAX_COMMAND_BYTES),title[1],now);
 if(Math.abs(Date.parse(command.createdAt)-created)>120000)throw Error('command-creation-time-mismatch');
 return {version:1,issueNumber:issue.number,issueId:issue.id,actorId:issue.user.id,commandDigest:digest(raw),command};
}
const resultPath=(id:string)=>'responses/'+id+'.json';
/** Blob IDs of all published responses, read with two requests however many there are. */
async function publishedResponses(base:string,rootTree:unknown,api:BridgeGitHub):Promise<Map<string,string>>{
 const tree=async(sha:unknown)=>{
  if(!isGitObjectId(sha))throw Error('invalid-tree');
  const value=(await api.get(base+'/git/trees/'+sha)).value;
  if(value?.sha!==sha||value.truncated!==false||!Array.isArray(value.tree))throw Error('invalid-tree');
  return value.tree as any[];
 };
 const published=new Map<string,string>(),folder=(await tree(rootTree)).find(e=>e?.path==='responses');
 if(!folder)return published;
 if(folder.type!=='tree')throw Error('invalid-tree');
 for(const entry of await tree(folder.sha)){
  if(typeof entry?.path!=='string'||!isGitObjectId(entry.sha))throw Error('invalid-tree');
  published.set('responses/'+entry.path,entry.sha);
 }
 return published;
}
const contents=(base:string,p:string,ref:string)=>base+'/contents/'+p+'?ref='+encodeURIComponent(ref);
export async function fetchOnce(config:FetchConfig,api:BridgeGitHub,now=Date.now()):Promise<{accepted:number;rejected:number;published:number;conflicts:number}>{
 const base='/repos/'+config.repository,result={accepted:0,rejected:0,published:0,conflicts:0};
 directory(config.spoolDir,process.getuid?.());directory(config.resultDir,config.resultOwnerUid);
 checkRepository((await api.get(base)).value,config);
 const branch=(await api.get(base+'/branches/'+encodeURIComponent(config.defaultBranch))).value;
 const head=branch?.commit?.sha;if(!isGitObjectId(head))throw Error('invalid-default-branch');
 const published=await publishedResponses(base,branch.commit.commit?.tree?.sha,api);
 // Collect a bounded window first so duplicate command IDs cannot select one arbitrarily.
 const issues:any[]=[];let exhausted=false;
 for(let page=1;page<=5;page++){
  const list=(await api.get(base+'/issues?state=all&sort=created&direction=desc&per_page=100&page='+page)).value;
  if(!Array.isArray(list)||list.length>100)throw Error('invalid-issue-list');
  for(const entry of list){
   const t=Date.parse(entry?.created_at);if(!Number.isFinite(t))throw Error('invalid-issue-date');
   if(t>=now-MAX_TTL_MS-120000&&typeof entry.title==='string'&&entry.title.startsWith('Factory command '))issues.push(entry);
  }
  if(list.length<100||Date.parse(list[list.length-1]?.created_at)<now-MAX_TTL_MS-120000){exhausted=true;break}
 }
 if(!exhausted)throw Error('command-intake-window-limit');
 const ids=new Map<string,number>();
 for(const issue of issues){const id=issue.title.slice('Factory command '.length);ids.set(id,(ids.get(id)||0)+1)}
 for(const listed of issues.slice().sort((a,b)=>Number(a.number)-Number(b.number))){
  try{
   const expectedId=listed.title.slice('Factory command '.length);
   if(ids.get(expectedId)!==1||!isId(expectedId)||!isPositiveInt(listed.number))throw Error('duplicate-or-invalid-command');
   if(published.has(resultPath(expectedId)))continue; // durable response avoids replay after disk loss
   const issue=(await api.get(base+'/issues/'+listed.number)).value;
   if(issue?.id!==listed.id||issue?.number!==listed.number||issue?.title!==listed.title||issue?.created_at!==listed.created_at||issue?.updated_at!==listed.updated_at||issue?.body!==listed.body)throw Error('issue-changed-during-read');
   const proof=await api.issueEditProof(config.repository,listed.number);
   const envelope=verifyIssue(issue,proof,config,now);
   if(immutableWrite(config.spoolDir,expectedId+'.json',envelope,config.spoolGid))result.accepted++;
   else{
    const prior=verifyEnvelope(parseJson(secureRead(path.join(config.spoolDir,expectedId+'.json'),MAX_COMMAND_BYTES*2,process.getuid?.()),MAX_COMMAND_BYTES*2),expectedId);
    if(prior.commandDigest!==envelope.commandDigest||prior.issueId!==envelope.issueId)throw Error('command-reused');
   }
  }catch{result.rejected++}
 }
 // Results only from the isolated apply worker, bound to the immutable verified envelope.
 for(const id of listIds(config.resultDir)){
  try{
   const env=verifyEnvelope(parseJson(secureRead(path.join(config.spoolDir,id+'.json'),MAX_COMMAND_BYTES*2,process.getuid?.()),MAX_COMMAND_BYTES*2),id);
   if(!config.actors.some(a=>a.id===env.actorId))throw Error('actor-no-longer-approved');
   const raw=secureRead(path.join(config.resultDir,id+'.json'),MAX_RESULT_BYTES,config.resultOwnerUid);
   const document=verifyResult(parseJson(raw,MAX_RESULT_BYTES),env);
   const expected=Buffer.from(JSON.stringify(document)+'\n');
   const existing=published.get(resultPath(id));
   if(existing){if(gitBlob(expected,existing.length)!==existing)result.conflicts++;continue}
   // Re-check private repo identity before every write. Without a SHA, GitHub refuses to overwrite an existing response.
   checkRepository((await api.get(base)).value,config);
   const put=await api.put(base+'/contents/'+resultPath(id),{message:'Publish verified command response '+id,content:expected.toString('base64'),branch:config.defaultBranch});
   if(put.status===201)result.published++;
   else if(put.status===409||put.status===422){
    const after=await api.get(contents(base,resultPath(id),config.defaultBranch),true);
    if(after.status===404||!decodeContent(after.value,resultPath(id),undefined,MAX_RESULT_BYTES).equals(expected))result.conflicts++;
   }else result.conflicts++;
  }catch{result.conflicts++}
 }
 return result;
}
export async function runFetchCLI(){
 if(process.argv.length!==3)throw Error('usage: controlBridgeFetch <absolute-config-path>');
 const config=fetchConfig(loadConfig(process.argv[2]));
 const token=secureRead(config.credentialFile,1024,process.getuid?.(),true).toString('utf8').trim();
 if(!/^[A-Za-z0-9_]{20,300}$/.test(token))throw Error('invalid-credential-file');
 const counts=await fetchOnce(config,new GitHub(token));
 // Never print credentials, raw commands, comments, provider errors or repository information.
 console.log(JSON.stringify(counts));
}
