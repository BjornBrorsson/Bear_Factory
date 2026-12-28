import * as fs from 'fs';
import * as path from 'path';
import {createHash,randomUUID} from 'crypto';
import {readPortfolioSnapshot} from '../dashboard/portfolioSnapshot';
import {gitBlobMatches,readTicketDetail} from '../dashboard/ticketDetails';
import {credential,github,TicketPublishProject,GitHubError} from '../dashboard/ticketPublisher';
import {reviewIdentity,ReviewEvidenceManifest} from '../dashboard/reviewEvidenceStore';
import {collectReviewEvidence} from './reviewEvidenceCollector';

export interface ReviewEvidenceWorkerConfig {
 schemaVersion:1;enabled:boolean;snapshotFile:string;evidenceRoot:string;projects:Array<TicketPublishProject&{repositoryId:number}>;
 dailyLfsLimitBytes:number;cacheLimitBytes:number;
}
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function dir(p:string){const s=fs.lstatSync(p);if(!path.isAbsolute(p)||!s.isDirectory()||s.uid!==0||(s.mode&0o022)!==0)throw new Error('Review evidence directory not root-owned');}
function write(file:string,data:Buffer|unknown,mode=0o640){const tmp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,Buffer.isBuffer(data)?data:JSON.stringify(data),{mode,flag:'wx'});fs.renameSync(tmp,file);}
function budget(config:ReviewEvidenceWorkerConfig,amount:number){
 const file=path.join(config.evidenceRoot,'lfs-budget.json'),day=new Date().toISOString().slice(0,10);let used=0;
 if(fs.existsSync(file)){const st=fs.lstatSync(file);if(!st.isFile()||st.uid!==0||(st.mode&0o022)!==0||st.size>4096)throw new Error('Invalid private LFS budget');const prior=JSON.parse(fs.readFileSync(file,'utf8'));if(prior.day===day&&Number.isSafeInteger(prior.used)&&prior.used>=0)used=prior.used;}
 if(!Number.isSafeInteger(amount)||amount<0||used+amount>config.dailyLfsLimitBytes)throw new Error('Daily evidence transfer budget reached');
 if(amount>0)write(file,{day,used:used+amount});
}
/** Authorized LFS download. The repository token is used ONLY at GitHub's batch
 * endpoint, and the short-lived returned CDN URL is never logged or exported. */
export async function downloadGitHubReviewLfs(repository:string,token:string,object:{oid:string;size:number},reserve:(bytes:number)=>void):Promise<Buffer>{
 if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)||!sha(object.oid)||!Number.isSafeInteger(object.size)||object.size<1||object.size>12*1024*1024)throw new Error('Invalid LFS object');
 reserve(object.size); // count attempted transfers, including failures, before downloading
 const r=await fetch('https://github.com/'+repository+'.git/info/lfs/objects/batch',{method:'POST',headers:{Authorization:'Basic '+Buffer.from('x-access-token:'+token).toString('base64'),Accept:'application/vnd.git-lfs+json','Content-Type':'application/vnd.git-lfs+json','User-Agent':'factory-review-evidence'},body:JSON.stringify({operation:'download',transfers:['basic'],objects:[object]}),redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw new GitHubError(r.status);
 const batch=await r.json();if(!Array.isArray(batch.objects)||batch.objects.length!==1)throw new Error('LFS object response invalid');
 const item=batch.objects[0],action=item.actions?.download;
 if(item.oid!==object.oid||item.size!==object.size||item.error||typeof action?.href!=='string')throw new Error('LFS download not authorized');
 const u=new URL(action.href);if(u.protocol!=='https:'||!['github-cloud.githubusercontent.com','objects.githubusercontent.com'].includes(u.hostname)||u.username||u.password||u.port)throw new Error('Unapproved LFS download host');
 const headers:Record<string,string>={};
 if(action.header!==undefined){if(!action.header||typeof action.header!=='object'||Array.isArray(action.header))throw new Error('Invalid LFS headers');for(const [k,v] of Object.entries(action.header)){if(!/^(?:accept|content-type|authorization)$/i.test(k)||typeof v!=='string'||v.length>4096||/[\r\n]/.test(v)||v.includes(token)||v.includes(Buffer.from('x-access-token:'+token).toString('base64')))throw new Error('Unsafe LFS download header');headers[k]=v;}}
 const img=await fetch(u,{headers,redirect:'error',signal:AbortSignal.timeout(35000)});
 if(!img.ok||!img.body)throw new Error('LFS image download unavailable');
 const length=img.headers.get('content-length');if(length!==null&&Number(length)!==object.size)throw new Error('LFS response size mismatch');
 const chunks:Buffer[]=[];let total=0;const reader=img.body.getReader();
 try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>object.size){await reader.cancel();throw new Error('LFS transfer exceeded expected size');}chunks.push(Buffer.from(value));}}finally{reader.releaseLock();}
 if(total!==object.size)throw new Error('LFS response truncated');
 const b=Buffer.concat(chunks,total);if(createHash('sha256').update(b).digest('hex')!==object.oid)throw new Error('LFS content digest mismatch');return b;
}
export async function processReviewEvidenceQueue(config:ReviewEvidenceWorkerConfig):Promise<number>{
 if(process.platform!=='linux'||process.getuid?.()!==0||config.schemaVersion!==1||config.enabled!==true||!Array.isArray(config.projects)||config.projects.length>50||!Number.isSafeInteger(config.dailyLfsLimitBytes)||config.dailyLfsLimitBytes<0||config.dailyLfsLimitBytes>200*1024*1024||!Number.isSafeInteger(config.cacheLimitBytes)||config.cacheLimitBytes<80*1024*1024||config.cacheLimitBytes>1024*1024*1024)throw new Error('Review evidence worker not enabled or limits invalid');
 const manifests=path.join(config.evidenceRoot,'manifests'),blobs=path.join(config.evidenceRoot,'blobs');
 [config.evidenceRoot,manifests,blobs].forEach(dir);
 const cacheBytes=fs.readdirSync(blobs,{withFileTypes:true}).filter(x=>x.isFile()&&sha(x.name)).reduce((sum,x)=>sum+fs.lstatSync(path.join(blobs,x.name)).size,0);
 if(cacheBytes+80*1024*1024>config.cacheLimitBytes)return 0;
 const boards=readPortfolioSnapshot(config.snapshotFile);
 for(const board of boards){
  const projects=config.projects.filter(p=>p.repository===board.repository&&p.name===board.board&&p.writeEnabled===true&&Number.isSafeInteger(p.repositoryId));
  if(board.mode!=='tickets'||board.writeEnabled!==true||board.repoStatus?.private!==true||!board.revision||projects.length!==1||!board.ticketRoot)continue;
  const project=projects[0];
  for(const t of board.tickets||[]){
   if(!t.detailKey||!t.blobSha||!['assistance required','review','needs review'].includes(t.column.trim().toLowerCase()))continue;
   const detail=readTicketDetail(config.snapshotFile,t.detailKey).detail;
   if(!gitBlobMatches(detail.markdown,detail.blobSha)||!/(?:Verification\/|\.png\b|\.jpe?g\b|\.webp\b|PROJECT_LOG\.md)/i.test(detail.markdown))continue;
   const identity=reviewIdentity(detail.repository,detail.ticketPath,detail.blobSha),file=path.join(manifests,'review-'+identity+'.json');
   if(fs.existsSync(file))continue; // one verified attempt per exact ticket blob; never re-download simply for a new repository commit
   const token=credential(project);
   const collection=await collectReviewEvidence({repository:detail.repository,repositoryId:project.repositoryId,revision:detail.revision,ticketMarkdown:detail.markdown,read:suffix=>github(detail.repository,token,'GET',suffix),downloadLfs:object=>downloadGitHubReviewLfs(detail.repository,token,object,size=>budget(config,size))});
   const attachments=[];
   for(const a of collection.attachments){
    const target=path.join(blobs,a.id);
    if(fs.existsSync(target)){const st=fs.lstatSync(target);if(!st.isFile()||st.size!==a.size||st.uid!==0||createHash('sha256').update(fs.readFileSync(target)).digest('hex')!==a.id)throw new Error('Existing review blob failed verification');}
    else write(target,a.bytes);
    attachments.push({id:a.id,sourcePath:a.sourcePath,caption:a.caption,mimeType:a.mimeType,size:a.size,sourceRevision:detail.revision});
   }
   const manifest:ReviewEvidenceManifest={schemaVersion:1,repository:detail.repository,ticketPath:detail.ticketPath,ticketBlobSha:detail.blobSha,ticketId:t.id,revision:detail.revision,checkedAt:new Date().toISOString(),attachments};
   write(file,manifest);
   return 1;
  }
 }
 return 0;
}
