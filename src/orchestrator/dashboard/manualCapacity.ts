import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { CapacityWindow, ProviderCapacity } from './providerCapacity';

interface ManualEntry { provider: string; window: CapacityWindow; checkedAt: string; }
export class ManualCapacityStore {
  constructor(private readonly root: string) {}
  private key(provider: string, window: string): string {
    return path.join(this.root,'capacity-'+createHash('sha256').update(JSON.stringify([provider,window])).digest('hex')+'.json');
  }
  save(input: any, current: ProviderCapacity[]): ManualEntry {
    const provider=current.find(p=>p.name===input?.provider);
    const window=provider?.windows.find(w=>w.name===input?.window);
    if (!provider || provider.status==='live' || !window) throw new Error('Manual override is restricted to non-live registered quota windows');
    const used=input.used, available=input.available;
    if (typeof used!=='number'||typeof available!=='number'||!Number.isFinite(used)||!Number.isFinite(available)||used<0||available<0||used+available>1e12) throw new Error('Invalid quota amounts');
    const total=used+available;
    if (window.unit==='percent' && Math.abs(total-100)>0.01) throw new Error('Percent amounts must total 100');
    if(typeof window.total==='number' && Math.abs(total-window.total)>0.01) throw new Error('Amounts must match the configured allowance');
    const reset=input.resetsAt;
    if(reset!==null && (typeof reset!=='string'||reset.length>40||!Number.isFinite(Date.parse(reset))||Date.parse(reset)<=Date.now())) throw new Error('Reset must be a future date');
    const entry:ManualEntry={provider:provider.name,window:{name:window.name,unit:window.unit,used,available,total,resetsAt:reset},checkedAt:new Date().toISOString()};
    fs.mkdirSync(this.root,{recursive:true,mode:0o700});
    const file=this.key(provider.name,window.name),tmp=file+'.'+randomUUID()+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(entry),{flag:'wx',mode:0o600});fs.renameSync(tmp,file);return entry;
  }
  merge(providers:ProviderCapacity[]):ProviderCapacity[] {
    return providers.map(p=>{
      if(p.status==='live')return p;
      let latest:string|null=null,found=false,stale=false;
      const windows=p.windows.map(w=>{
        try {
          const file=this.key(p.name,w.name);if(fs.statSync(file).size>4096)return w;
          const e=JSON.parse(fs.readFileSync(file,'utf8')) as ManualEntry;
          if(e.provider!==p.name||e.window?.name!==w.name||e.window.unit!==w.unit||!Number.isFinite(Date.parse(e.checkedAt)))return w;
          if(![e.window.used,e.window.available,e.window.total].every(v=>typeof v==='number'&&Number.isFinite(v)&&v>=0))return w;
          if(Date.now()-Date.parse(e.checkedAt)>86400000||(e.window.resetsAt&&Date.parse(e.window.resetsAt)<=Date.now())){stale=true;return w}
          if(!latest||e.checkedAt>latest)latest=e.checkedAt;found=true;return e.window;
        }catch{return w}
      });
      return found?{...p,status:'manual',source:'Owner-entered quota; expires at reset or after 24h',checkedAt:latest,windows}:stale?{...p,source:p.source+'; manual entry expired'}:p;
    });
  }
}