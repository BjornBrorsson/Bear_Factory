import { exact, record, absoluteFile, validUid, protectedConfigJson } from './safeInputs';
import * as path from 'node:path';

export interface Identity {
  issuer: string;
  audience: string;
  ownerAudience: string;
  otherAudiences: string[];
  serviceClientId: string;
  minIssuedAt: number;
  maxTokenLifetimeSeconds: number;
}
export interface Source { file: string; publisherUid: number; maxAgeSeconds: number }
export interface Project { alias: string; board: string; repository: string }
export interface Window { alias: string; name: string }
export interface Provider { alias: string; name: string; windows: Window[] }
export interface StartSettings { directory: string; agents: string[]; projects: string[] }
export interface RemoteConfig {
  schemaVersion: 1;
  enabled: true;
  port: number;
  identity: Identity;
  portfolio: Source|null;
  capacity: Source|null;
  sessionObservations: Source|null;
  /** Ticket job summary published by the executor. Optional, so existing configurations stay valid. */
  jobs: Source|null;
  /** Lets the authenticated caller start tickets. Off unless configured. */
  start: StartSettings|null;
  sessionProjectAliases: string[];
  projects: Project[];
  providers: Provider[];
}
const SLUG = /^[a-z][a-z0-9-]{0,47}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN_LIKE = /(?:github_pat_|gh[pousr]_|cfat_|sk-|AIza|AKIA|[a-zA-Z0-9]{32,})/i;
export const validAlias = (v: unknown): v is string => typeof v==='string' && SLUG.test(v) && !TOKEN_LIKE.test(v);
export const validTicket = (v: unknown): v is string => typeof v==='string' && ID.test(v) && !TOKEN_LIKE.test(v);
const validAudience = (v: unknown): v is string => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
function text(v: unknown, max=200): string {
  if (typeof v!=='string' || !v.length || v.length>max || v.trim()!==v || /[\u0000-\u001f\u007f]/.test(v)) throw Error('Invalid config text');
  return v;
}
function num(v: unknown, min: number, max: number): number {
  if (typeof v!=='number' || !Number.isSafeInteger(v) || v<min || v>max) throw Error('Invalid config integer'); return v;
}
function alias(v: unknown): string { if(!validAlias(v))throw Error('Invalid alias');return v; }
function arr(v: unknown, max: number): unknown[] { if(!Array.isArray(v)||v.length>max)throw Error('Config list limit');return v; }
function unique(v:string[]):void { if(new Set(v).size!==v.length)throw Error('Duplicate scope'); }
function source(v: unknown): Source|null {
  if(v===null)return null;
  const r=exact(v,['file','publisherUid','maxAgeSeconds']);
  if(!absoluteFile(r.file)||!validUid(r.publisherUid))throw Error('Invalid source');
  return {file:r.file,publisherUid:r.publisherUid,maxAgeSeconds:num(r.maxAgeSeconds,30,3600)};
}
function identity(v:unknown):Identity {
  const r=exact(v,['issuer','audience','ownerAudience','otherAudiences','serviceClientId','minIssuedAt','maxTokenLifetimeSeconds']);
  const issuer=text(r.issuer,128);
  if(!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)||!validAudience(r.audience)||!validAudience(r.ownerAudience))throw Error('Invalid identity');
  const others=arr(r.otherAudiences,20);
  if(!others.every(validAudience))throw Error('Invalid excluded audience');
  unique([r.audience,r.ownerAudience,...others]);
  const serviceClientId=text(r.serviceClientId,128);
  if(!/^[A-Za-z0-9.-]+\.access$/.test(serviceClientId))throw Error('Invalid service client');
  return {issuer,audience:r.audience,ownerAudience:r.ownerAudience,otherAudiences:others,
    serviceClientId,minIssuedAt:num(r.minIssuedAt,1,253402300799),maxTokenLifetimeSeconds:num(r.maxTokenLifetimeSeconds,60,3600)};
}
export function parseConfig(raw:unknown):RemoteConfig|null {
  const r=record(raw);
  if(r.schemaVersion!==1||typeof r.enabled!=='boolean')throw Error('Invalid remote config');
  if(!r.enabled)return null;
  const keys=['schemaVersion','enabled','port','identity','portfolio','capacity','sessionObservations','sessionProjectAliases','projects','providers'];
  exact(r,[...keys,...['jobs','start'].filter(k=>k in r)]);
  const readerUid=process.getuid?.();
  if(process.platform!=='linux'||!validUid(readerUid)||readerUid===0||process.geteuid?.()!==readerUid)throw Error('Separate unprivileged Linux reader required');
  const portfolio=source(r.portfolio),capacity=source(r.capacity),sessionObservations=source(r.sessionObservations),jobs=source(r.jobs??null);
  if([portfolio,capacity,sessionObservations,jobs].some(s=>s&&s.publisherUid===readerUid))throw Error('Publisher and reader must be different users');
  const projects=arr(r.projects,50).map(raw=>{
    const v=exact(raw,['alias','board','repository']);
    const repository=text(v.repository);if(!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository))throw Error('Invalid project repository');
    return {alias:alias(v.alias),board:text(v.board),repository};
  });
  const providers=arr(r.providers,50).map(raw=>{
    const v=exact(raw,['alias','name','windows']);
    const windows=arr(v.windows,30).map(raw=>{const w=exact(raw,['alias','name']);return {alias:alias(w.alias),name:text(w.name)};});
    unique(windows.map(w=>w.alias));unique(windows.map(w=>w.name));
    return {alias:alias(v.alias),name:text(v.name),windows};
  });
  unique(projects.map(p=>p.alias));unique(projects.map(p=>p.repository.toLowerCase()+'\0'+p.board));
  unique(providers.map(p=>p.alias));unique(providers.map(p=>p.name));
  if(jobs&&!projects.length)throw Error('Jobs require explicit project scope');
  if((portfolio===null)!==(projects.length===0)||(capacity===null)!==(providers.length===0))throw Error('Missing explicit source scopes');
  const sessionProjectAliases=arr(r.sessionProjectAliases,50).map(alias);
  unique(sessionProjectAliases);
  if((sessionObservations===null)!==(sessionProjectAliases.length===0)||sessionProjectAliases.some(a=>!projects.some(p=>p.alias===a)))throw Error('Sessions require explicit project scope');
  for(const a of sessionProjectAliases){
    const p=projects.find(p=>p.alias===a)!;
    if(p.board.length>120||!/[\p{L}\p{N}]/u.test(p.board[0]??'')||!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(p.board)||TOKEN_LIKE.test(p.board)||projects.filter(other=>other.board===p.board).length!==1)throw Error('Ambiguous or invalid session project label');
  }
  let start: StartSettings|null=null;
  if(r.start!==undefined&&r.start!==null){
    const s=exact(r.start,['directory','agents','projects']);
    if(!absoluteFile(s.directory)||!portfolio||!jobs)throw Error('Starting tickets requires a directory, the portfolio and the job summary');
    const directory=s.directory;
    if([portfolio,capacity,sessionObservations,jobs].some(source=>source&&(source.file+'/').startsWith(directory+'/')))throw Error('Start directory must not hold a data source');
    const agents=arr(s.agents,10).map(alias),startProjects=arr(s.projects,50).map(alias);
    unique(agents);unique(startProjects);
    if(!agents.length||!startProjects.length||startProjects.some(a=>!projects.some(p=>p.alias===a)))throw Error('Starting tickets requires explicit agents and projects');
    start={directory,agents,projects:startProjects};
  }
  if(sessionObservations&&sessionObservations.maxAgeSeconds>300)throw Error('Session freshness cannot exceed five minutes');
  unique([portfolio?.file,capacity?.file,sessionObservations?.file,jobs?.file].filter((v):v is string=>!!v));
  return {schemaVersion:1,enabled:true,port:num(r.port,1,65535),identity:identity(r.identity),portfolio,capacity,sessionObservations,jobs,start,sessionProjectAliases,projects,providers};
}
export function loadConfig(file:string):RemoteConfig|null {
  const config=parseConfig(protectedConfigJson(file));
  if(config&&[config.portfolio,config.capacity,config.sessionObservations,config.jobs].some(s=>s&&s.file===path.resolve(file)))throw Error('Config cannot be a data source');
  return config;
}
