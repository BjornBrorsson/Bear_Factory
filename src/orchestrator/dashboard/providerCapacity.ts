import * as fs from 'fs';

export interface CapacityWindow {
  name: string; unit: 'percent' | 'credits' | 'units'; used: number | null; available: number | null;
  total: number | null; resetsAt: string | null;
}
export interface ProviderCapacity {
  name: string; status: 'live' | 'manual' | 'unavailable' | 'offline'; source: string;
  checkedAt: string | null; windows: CapacityWindow[];
}
const str = (v: unknown, max = 200): string => {
  if (typeof v !== 'string' || !v.length || v.length > max) throw new Error('Invalid capacity label'); return v;
};
const time = (v: unknown): string | null => {
  if (v === null) return null; if (typeof v !== 'string' || !Number.isFinite(Date.parse(v)) || v.length > 40) throw new Error('Invalid capacity timestamp'); return v;
};
const amount = (v: unknown): number | null => {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e12) throw new Error('Invalid capacity amount'); return v;
};
/** Provider quota snapshot is display-only, never an authorization or dispatch source. Unknown is never zero. */
export function readProviderCapacity(file: string): ProviderCapacity[] {
  if (fs.statSync(file).size > 128*1024) throw new Error('Capacity snapshot too large');
  return parseProviderCapacity(JSON.parse(fs.readFileSync(file,'utf8')));
}

/** Parse bounded publisher bytes already read by a protected input adapter. */
export function parseProviderCapacity(value: unknown): ProviderCapacity[] {
  const raw = value as any;
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !Array.isArray(raw.providers) || raw.providers.length > 50) throw new Error('Invalid capacity snapshot');
  const keys = new Set<string>();
  return raw.providers.map((p:any) => {
    const name = str(p.name); if (keys.has(name)) throw new Error('Duplicate capacity provider'); keys.add(name);
    if (!['live','manual','unavailable','offline'].includes(p.status) || !Array.isArray(p.windows) || p.windows.length > 30) throw new Error('Invalid provider capacity');
    const windows = p.windows.map((w:any) => {
      if (!['percent','credits','units'].includes(w.unit)) throw new Error('Invalid capacity unit');
      const used=amount(w.used), available=amount(w.available), total=amount(w.total);
      if (w.unit==='percent' && [used,available,total].some(v=>v!==null&&v>100)) throw new Error('Invalid capacity percent');
      return {name:str(w.name),unit:w.unit,used,available,total,resetsAt:time(w.resetsAt)};
    });
    return {name,status:p.status,source:str(p.source,300),checkedAt:time(p.checkedAt),windows};
  });
}
export interface ProviderSession { provider: string; id: string; title: string; state: string | null; lastActivityAt: string | null; kind: 'cloud' | 'local'; url?: string; }
/** Return only whitelisted session metadata; never conversation text or credentials. */
export function readProviderSessions(file:string):ProviderSession[] {
  if(fs.statSync(file).size>128*1024)throw new Error('Session snapshot too large');
  const raw=JSON.parse(fs.readFileSync(file,'utf8'));
  if(raw.schemaVersion!==1)throw new Error('Invalid session snapshot');
  if(raw.sessions===undefined)return [];
  if(!Array.isArray(raw.sessions)||raw.sessions.length>200)throw new Error('Invalid session entries');
  return raw.sessions.map((s:any)=>{
    const id=str(s.id,100),provider=str(s.provider),title=str(s.title,300);
    if(!['cloud','local'].includes(s.kind)||!/^[a-zA-Z0-9._-]+$/.test(id))throw new Error('Invalid session identity');
    const state=s.state===null?null:str(s.state,80);
    const result:ProviderSession={provider,id,title,state,lastActivityAt:time(s.lastActivityAt),kind:s.kind};
    if(s.kind==='cloud'&&/^devin-[a-f0-9]+$/i.test(id))result.url='https://app.devin.ai/sessions/'+id;
    return result;
  });
}