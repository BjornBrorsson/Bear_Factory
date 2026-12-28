import * as fs from 'fs';
import * as path from 'path';
import { readPortfolioSnapshot } from './portfolioSnapshot';
export interface TicketTriage {repository:string;ticketPath:string;blobSha:string;classification:'agent-ready'|'split'|'human-gate';recommendation:string;checkedAt:string;current:boolean;board:string;id:string;title:string;detailKey?:string;}
export function readTicketTriage(snapshotFile:string):TicketTriage[]{
 const file=path.join(path.dirname(snapshotFile),'ticket-triage.json');if(!fs.existsSync(file))return [];
 const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>256*1024)throw new Error('Invalid triage snapshot');
 const raw=JSON.parse(fs.readFileSync(file,'utf8'));if(raw.schemaVersion!==1||!Array.isArray(raw.entries)||raw.entries.length>500)throw new Error('Invalid triage entries');
 const boards=readPortfolioSnapshot(snapshotFile);const entries:TicketTriage[]=[];
 for(const row of raw.entries){
  if(typeof row.repository!=='string'||typeof row.ticketPath!=='string'||typeof row.blobSha!=='string'||!['agent-ready','split','human-gate'].includes(row.classification)||typeof row.recommendation!=='string'||row.recommendation.length>1000||!Number.isFinite(Date.parse(row.checkedAt)))throw new Error('Invalid triage row');
  const board=boards.find(b=>b.repository===row.repository),ticket=board?.tickets?.find(t=>t.ticketPath===row.ticketPath);if(!board||!ticket)continue;
  if(['completed','done'].includes(ticket.column.toLowerCase()))continue;
  entries.push({repository:row.repository,ticketPath:row.ticketPath,blobSha:row.blobSha,classification:row.classification,recommendation:row.recommendation,checkedAt:row.checkedAt,current:ticket.blobSha===row.blobSha,board:board.board,id:ticket.id,title:ticket.title,detailKey:ticket.detailKey});
 }
 return entries;
}