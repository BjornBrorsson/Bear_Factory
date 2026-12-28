import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { readPortfolioSnapshot } from './portfolioSnapshot';

export interface TicketDetail {key:string;repository:string;revision:string;ticketPath:string;blobSha:string;markdown:string;}
export function ticketDetailKey(repository:string,revision:string,ticketPath:string):string{return createHash('sha256').update(JSON.stringify([repository,revision,ticketPath])).digest('hex')}
const validKey=(key:string)=>/^[a-f0-9]{64}$/.test(key);
function detailFile(snapshotFile:string,key:string){if(!validKey(key))throw new Error('Invalid ticket detail key');return path.join(path.dirname(snapshotFile),'ticket-details',key+'.json')}
type TicketDetailIdentity = Omit<TicketDetail,'markdown'>;
const MAX_DETAIL_BYTES=1024*1024;
/** GitHub's currently supported SHA-1 object identity includes the Git blob header, not just Markdown text. */
export function gitBlobMatches(content:Buffer|string,sha:string):boolean{
 if(!/^[a-f0-9]{40}$/.test(sha))return false;
 const bytes=typeof content==='string'?Buffer.from(content,'utf8'):content;
 return createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')===sha;
}
function readDetailFile(snapshotFile:string,identity:TicketDetailIdentity):TicketDetail{
 const {key,repository,revision,ticketPath,blobSha}=identity;
 const file=detailFile(snapshotFile,key),stat=fs.lstatSync(file);
 if(!stat.isFile()||stat.size>MAX_DETAIL_BYTES)throw new Error('Ticket detail unavailable');
 const detail=JSON.parse(fs.readFileSync(file,'utf8')) as TicketDetail;
 if(detail.key!==key||detail.repository!==repository||detail.revision!==revision||detail.ticketPath!==ticketPath||detail.blobSha!==blobSha||typeof detail.markdown!=='string'||ticketDetailKey(repository,revision,ticketPath)!==key)throw new Error('Ticket detail identity mismatch');
 return detail;
}
/** An immutable cache hit must prove both the full registered identity and Git blob bytes. */
export function readVerifiedCachedMarkdown(snapshotFile:string,identity:TicketDetailIdentity):string|undefined{
 try{const detail=readDetailFile(snapshotFile,identity);return gitBlobMatches(detail.markdown,identity.blobSha)?detail.markdown:undefined}catch{return undefined}
}
export function writeTicketDetail(snapshotFile:string,detail:TicketDetail){
  const file=detailFile(snapshotFile,detail.key);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o750});
  // Rebuild an invalid pre-existing file after a cache miss; never accept its previous bytes solely because the key exists.
  try{if(readDetailFile(snapshotFile,detail).markdown===detail.markdown)return}catch{/* Missing or invalid cache entry. */}
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,JSON.stringify(detail),{flag:'wx',mode:0o640});fs.renameSync(tmp,file)}finally{try{fs.unlinkSync(tmp)}catch{/* Rename completed or write failed. */}}
}
export function hasTicketDetail(snapshotFile:string,key:string):boolean{try{return fs.lstatSync(detailFile(snapshotFile,key)).isFile()}catch{return false}}
export function readTicketDetail(snapshotFile:string,key:string){
 const board=readPortfolioSnapshot(snapshotFile).find(b=>b.tickets?.some(t=>t.detailKey===key));
 const ticket=board?.tickets?.find(t=>t.detailKey===key);
 if(!board||!ticket||!board.repository||!board.revision||!board.ticketRoot||!ticket.blobSha)throw new Error('Ticket no longer registered');
 const detail=readDetailFile(snapshotFile,{key,repository:board.repository,revision:board.revision,ticketPath:board.ticketRoot+'/'+ticket.ticketPath,blobSha:ticket.blobSha});
 return {board:board.board,ticket,detail};
}
export function pruneTicketDetails(snapshotFile:string,activeKeys:Set<string>){
 const dir=path.join(path.dirname(snapshotFile),'ticket-details');if(!fs.existsSync(dir))return;
 // Only remove obsolete, regular cache files belonging to this snapshot after a successful refresh.
 for(const ent of fs.readdirSync(dir,{withFileTypes:true}))if(ent.isFile()&&/^[a-f0-9]{64}\.json$/.test(ent.name)&&!activeKeys.has(ent.name.slice(0,-5))){try{fs.unlinkSync(path.join(dir,ent.name))}catch{/* cache cleanup advisory */}}
}