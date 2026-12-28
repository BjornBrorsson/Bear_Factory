import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { readPortfolioSnapshot } from './portfolioSnapshot';

export interface TicketDetail {key:string;repository:string;revision:string;ticketPath:string;blobSha:string;markdown:string;}
export function ticketDetailKey(repository:string,revision:string,ticketPath:string):string{return createHash('sha256').update(JSON.stringify([repository,revision,ticketPath])).digest('hex')}
const validKey=(key:string)=>/^[a-f0-9]{64}$/.test(key);
function detailFile(snapshotFile:string,key:string){if(!validKey(key))throw new Error('Invalid ticket detail key');return path.join(path.dirname(snapshotFile),'ticket-details',key+'.json')}
export function writeTicketDetail(snapshotFile:string,detail:TicketDetail){
  const file=detailFile(snapshotFile,detail.key);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o750});
  if(fs.existsSync(file))return;
  const tmp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(detail),{flag:'wx',mode:0o640});fs.renameSync(tmp,file);
}
export function hasTicketDetail(snapshotFile:string,key:string):boolean{try{return fs.lstatSync(detailFile(snapshotFile,key)).isFile()}catch{return false}}
export function readTicketDetail(snapshotFile:string,key:string){
 const board=readPortfolioSnapshot(snapshotFile).find(b=>b.tickets?.some(t=>t.detailKey===key));
 const ticket=board?.tickets?.find(t=>t.detailKey===key);
 if(!board||!ticket||!board.repository||!board.revision||!board.ticketRoot||!ticket.blobSha)throw new Error('Ticket no longer registered');
 const file=detailFile(snapshotFile,key),stat=fs.lstatSync(file);
 if(!stat.isFile()||stat.size>1024*1024)throw new Error('Ticket detail unavailable');
 const detail=JSON.parse(fs.readFileSync(file,'utf8')) as TicketDetail;
 const fullPath=board.ticketRoot+'/'+ticket.ticketPath;
 if(detail.key!==key||detail.repository!==board.repository||detail.revision!==board.revision||detail.ticketPath!==fullPath||detail.blobSha!==ticket.blobSha||typeof detail.markdown!=='string'||ticketDetailKey(board.repository,board.revision,fullPath)!==key)throw new Error('Ticket detail identity mismatch');
 return {board:board.board,ticket,detail};
}
export function pruneTicketDetails(snapshotFile:string,activeKeys:Set<string>){
 const dir=path.join(path.dirname(snapshotFile),'ticket-details');if(!fs.existsSync(dir))return;
 // Only remove obsolete, regular cache files belonging to this snapshot after a successful refresh.
 for(const ent of fs.readdirSync(dir,{withFileTypes:true}))if(ent.isFile()&&/^[a-f0-9]{64}\.json$/.test(ent.name)&&!activeKeys.has(ent.name.slice(0,-5))){try{fs.unlinkSync(path.join(dir,ent.name))}catch{/* cache cleanup advisory */}}
}