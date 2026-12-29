import assert from 'node:assert/strict';
import { discoverCliCapabilities, planLocalTurn, planClaudeStop, planScopedSessionRead,
  type CliProvider, type CliProbeTransport, type ProbeQuery, type CliCapabilities, type HostPlatform,
  type CliBinding, type AccountEvidence, type QuotaEvidence, type BudgetLease,
  type ExecutionProof, type SessionEvidence } from '../src/orchestrator/adapters/providerCliProtocol';

const NOW=2_000_000_000_000, ROOT='/synthetic/worktree', RUNNER='fixture-runner';
function help(flags:string[],commands:string[]) {
  return 'Usage: fixture [options]\nOptions:\n'+flags.map(f=>'  '+f+'  option').join('\n')+
    '\nCommands:\n'+commands.map(c=>'  '+c+'  command').join('\n');
}
class Fake implements CliProbeTransport {
  calls:string[]=[];
  table:Record<string,string>;
  constructor(top:string,version='1.2.3') { this.table={'--version':version,'--help':top}; }
  async probe(runnerId:string,executable:'devin'|'claude'|'agy',query:ProbeQuery) {
    assert.equal(runnerId,RUNNER);
    const key=query.join(' '); this.calls.push(executable+' '+key);
    return { exitCode:this.table[key]!==undefined?0:1,stdout:this.table[key]||'' };
  }
}
function fakeFor(p:CliProvider) {
  let f:Fake;
  if(p==='devin-local') {
    f=new Fake(help(['-p, --print','--resume','--model','--sandbox','--process-model','--permission-mode'],['auth','list','models']));
    f.table['auth --help']=help([],['status']); f.table['list --help']=help(['--format'],[]);
    f.table['models --help']=help([],['list']); f.table['models list --help']=help(['--format'],[]);
  } else if(p==='devin-cloud') {
    f=new Fake(help(['-p, --print','--cloud','--resume'],['cloud']));
    f.table['cloud --help']=help([],['drs']); f.table['cloud drs --help']=help([],['whoami']);
  } else if(p==='claude-code') {
    f=new Fake(help(['-p, --print','--resume','--model','--permission-mode','--max-turns','--output-format'],['auth','agents','stop']));
    f.table['auth --help']=help([],['status']); f.table['agents --help']=help(['--json','--all','--cwd'],[]);
    f.table['stop --help']=help([],[]);
  } else {
    f=new Fake(help(['-p, --print','--conversation','--model','--sandbox','--mode','--settings','--output-format','--print-timeout'],['login','usage','conversations']));
    f.table['login --help']=help(['--status'],[]); f.table['usage --help']=help(['--json'],[]);
    f.table['conversations --help']=help([],['list']); f.table['conversations list --help']=help([],[]);
  }
  return f;
}
async function fixture(p:CliProvider,platform:HostPlatform='linux') {
  const fake=fakeFor(p);
  const capabilities=await discoverCliCapabilities(fake,p,RUNNER,platform,()=>NOW);
  return {fake,capabilities};
}
function req(p:CliProvider,c:CliCapabilities) {
  const binding:CliBinding={enabled:true,provider:p,runnerId:RUNNER,accountSubject:'fixture-personal',plan:'fixture-plan',allowedRoots:[ROOT]};
  const account:AccountEvidence={provider:p,runnerId:RUNNER,subject:binding.accountSubject,plan:binding.plan,auth:'personal-subscription',source:'cli-auth-verified',observedAtMs:NOW};
  const quota:QuotaEvidence={provider:p,runnerId:RUNNER,accountSubject:binding.accountSubject,observedAtMs:NOW,
    model:'fixture-standard',bucketId:'fixture-bucket',source:'cli-verified',billing:p==='devin-local'?'free-standard-local':'included-subscription',
    rateLimitAvailable:true,modelEntitlementVerified:true,
    windows:p==='devin-local'?[]:[300,10080].map(durationMins=>({durationMins,usedPercent:35,resetsAtMs:NOW+1000*60}))};
  const lease:BudgetLease={id:'fixture-lease',provider:p,runnerId:RUNNER,accountSubject:binding.accountSubject,cwd:ROOT,
    model:quota.model,bucketId:quota.bucketId,expiresAtMs:NOW+600_000,atomicLeaseVerified:true,terminalHoldAndRenewVerified:true,
    windows:p==='devin-local'?[]:[300,10080].map(durationMins=>({durationMins,othersReserved:5,requested:10,margin:5,cap:95}))};
  const proof:ExecutionProof={ownerAuthorized:true,isolatedRunnerVerified:true,sandboxVerified:true,
    extraSpendDisabledVerified:true,noCredentialOverridesVerified:true,noRetryAfterTimeoutVerified:true};
  return {binding,capabilities:c,account,quota,lease,proof,cwd:ROOT,objective:'Run local fixture tests',nowMs:NOW};
}
function session(p:CliProvider,state:SessionEvidence['state']='idle'):SessionEvidence {
  return {provider:p,runnerId:RUNNER,accountSubject:'fixture-personal',cwd:ROOT,
    id:p==='claude-code'?'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee':'fixture-session',state,
    observedAtMs:NOW,explicitlyAdopted:true,kind:'conversation'};
}
let passes=0;
async function test(label:string,fn:()=>void|Promise<void>){await fn();passes++;console.log('PASS',label);}
async function run(){
  await test('old help omits capabilities, prose does not enable them or trigger commands',async()=>{
    const f=new Fake('Usage: fixture\nOptions:\n  --model <MODEL>  Set model; --sandbox is unsupported\nCommands:\n  auth  authenticate\n', '2.0.0');
    f.table['auth --help']=help([],[]);
    const c=await discoverCliCapabilities(f,'devin-local',RUNNER,'win32',()=>NOW);
    assert.equal(c.installed,true); assert.equal(c.startFlagsPresent,false);
    assert.equal(c.version,'2.0.0'); assert.equal(c.flags.includes('--sandbox'),false);
    assert.deepEqual(f.calls,['devin --version','devin --help','devin auth --help']);
    assert.throws(()=>planLocalTurn(req('devin-local',c)),/flags/);
  });
  await test('version alone never declares capability',async()=>{
    const f=new Fake('', '999.999.999'); delete f.table['--help'];
    const c=await discoverCliCapabilities(f,'antigravity',RUNNER,'linux',()=>NOW);
    assert.equal(c.installed,false); assert.equal(c.startFlagsPresent,false); assert.deepEqual(c.reads,{});
  });
  await test('unsupported older Antigravity quota command is never probed',async()=>{
    const f=new Fake(help(['-p','--model'],['login']),'1.0.0');
    f.table['login --help']=help(['--status'],[]);
    const c=await discoverCliCapabilities(f,'antigravity',RUNNER,'linux',()=>NOW);
    assert.equal(c.reads.quota,undefined); assert.equal(f.calls.some(x=>x.includes('usage')),false);
  });
  await test('real feature declarations produce read plans, not reads',async()=>{
    const d=await fixture('devin-local'),c=await fixture('claude-code'),a=await fixture('antigravity'),dc=await fixture('devin-cloud');
    assert.equal(d.capabilities.startFlagsPresent,true);
    assert.deepEqual(d.capabilities.reads.models?.argv,['models','list','--format','json','--process-model','in-process']);
    assert.equal(d.capabilities.reads.quota,undefined);
    assert.equal(c.capabilities.reads.sessions?.requiresExactCwd,true);
    assert.equal(d.capabilities.reads.sessions?.scopeMode,'process-cwd');
    assert.equal(a.capabilities.reads.sessions,undefined);
    assert.equal(c.capabilities.reads.quota,undefined);
    assert.deepEqual(a.capabilities.reads.quota?.argv,['usage','--json']);
    assert.deepEqual(dc.capabilities.reads.account?.argv,['cloud','drs','whoami']);
    assert.equal(dc.capabilities.reads.models,undefined);
    for(const f of [d.fake,c.fake,a.fake,dc.fake]) assert.ok(f.calls.every(x=>x.endsWith('--help')||x.endsWith('--version')));
  });
  await test('native Windows Devin remains blocked even when help advertises sandbox',async()=>{
    const {capabilities:c}=await fixture('devin-local','win32');
    assert.equal(c.startFlagsPresent,false);
    assert.throws(()=>planLocalTurn(req('devin-local',c)),/flags|Windows/);
  });
  await test('cloud never inherits local model or quota evidence',async()=>{
    const {capabilities:c}=await fixture('devin-cloud');
    assert.equal(c.startFlagsPresent,true);
    assert.throws(()=>planLocalTurn(req('devin-cloud',c)),/Cloud launch/);
    const d=await fixture('devin-local');
    assert.throws(()=>planLocalTurn({...req('devin-local',d.capabilities),capabilities:c}),/unverified/);
  });
  await test('personal bindings, exact workspace and fresh observations fail closed',async()=>{
    const {capabilities:c}=await fixture('claude-code'); const r=req('claude-code',c);
    assert.throws(()=>planLocalTurn({...r,binding:{...r.binding,enabled:undefined}}),/unverified/);
    for(const auth of ['api-billing','signed-out','unknown'] as const)
      assert.throws(()=>planLocalTurn({...r,account:{...r.account,auth}}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,account:{...r.account,subject:'work'}}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,account:{...r.account,source:'browser-verified'}}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,account:{...r.account,runnerId:'different'}}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,account:{...r.account,observedAtMs:NOW-60001}}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,cwd:ROOT+'/..'}),/unverified/);
    assert.throws(()=>planLocalTurn({...r,capabilities:{...c,detectedAtMs:NOW-60001}}),/unverified/);
  });
  await test('quota admission requires both windows, no reset or over-cap reservation',async()=>{
    const {capabilities:c}=await fixture('antigravity'); const r=req('antigravity',c);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,windows:[]}}),/Both/);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,source:'manual'}}),/entitlement/);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,observedAtMs:NOW-60001}}),/stale/);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,windows:r.quota.windows.map(w=>({...w,resetsAtMs:NOW}))}}),/reset/);
    assert.throws(()=>planLocalTurn({...r,lease:{...r.lease,windows:r.lease.windows.map(w=>({...w,othersReserved:65}))}}),/over-cap/);
    assert.throws(()=>planLocalTurn({...r,lease:{...r.lease,windows:r.lease.windows.map(w=>({...w,cap:100}))}}),/over-cap/);
    assert.throws(()=>planLocalTurn({...r,lease:{...r.lease,expiresAtMs:NOW}}),/reservation/);
    assert.throws(()=>planLocalTurn({...r,lease:{...r.lease,expiresAtMs:NOW+299999}}),/reservation/);
    assert.throws(()=>planLocalTurn({...r,lease:{...r.lease,terminalHoldAndRenewVerified:false} as unknown as BudgetLease}),/reservation/);
    assert.throws(()=>planLocalTurn({...r,proof:{...r.proof,noRetryAfterTimeoutVerified:false} as unknown as ExecutionProof}),/proof/);
    assert.throws(()=>planLocalTurn({...r,proof:{...r.proof,extraSpendDisabledVerified:false} as unknown as ExecutionProof}),/proof/);
  });
  await test('free local Devin requires live Free model proof and no priority/model fallback',async()=>{
    const {capabilities:c}=await fixture('devin-local'); const r=req('devin-local',c);
    const p=planLocalTurn(r);
    assert.deepEqual(p.argv,['--process-model','in-process','--model','fixture-standard','--sandbox','--permission-mode','accept-edits','-p',r.objective]);
    assert.equal(p.dispatchable,false);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,billing:'included-subscription'}}),/free standard/);
    assert.throws(()=>planLocalTurn({...r,quota:{...r.quota,model:'fixture-priority'},lease:{...r.lease,model:'fixture-priority'}}),/entitlement/);
    assert.throws(()=>planLocalTurn({...r,proof:{...r.proof,sandboxVerified:false} as unknown as ExecutionProof}),/Sandbox/);
    assert.throws(()=>planLocalTurn({...r,objective:'/skill'}),/objective/);
  });
  await test('Claude and Antigravity plans keep bounded args, no unsafe flags or credit fallback',async()=>{
    for(const kind of ['claude-code','antigravity'] as const){
      const {capabilities:c}=await fixture(kind);const r=req(kind,c);const p=planLocalTurn(r);
      assert.equal(p.dispatchable,false);assert.equal(p.timeoutMs,300000);
      assert.equal(p.timeoutPolicy,'hold-lease-and-reconcile-no-retry');
      assert.equal(p.argv.includes('--dangerously-skip-permissions'),false);
      if(kind==='claude-code') assert.ok(p.argv.includes('--max-turns'));
      else assert.deepEqual(JSON.parse(p.argv[p.argv.indexOf('--settings')+1]),{useG1Credits:false,modelProvider:''});
      assert.throws(()=>planLocalTurn({...r,objective:'--dangerously-skip-permissions'}),/objective/);
      assert.throws(()=>planLocalTurn({...r,objective:'   /skill do something'}),/objective/);
    }
  });
  await test('Antigravity disables slash expansion only when installed declaration supports the flag',async()=>{
    const f=fakeFor('antigravity'); f.table['--help']=help(['-p','--conversation','--model','--sandbox','--mode','--settings','--output-format','--print-timeout','--disable-slash-commands'],['login','usage','conversations']);
    const c=await discoverCliCapabilities(f,'antigravity',RUNNER,'linux',()=>NOW);
    const p=planLocalTurn(req('antigravity',c)); assert.equal(p.argv.includes('--disable-slash-commands'),true);
    const old=await fixture('antigravity'); assert.equal(planLocalTurn(req('antigravity',old.capabilities)).argv.includes('--disable-slash-commands'),false);
  });
  await test('scoped session read requires exact process cwd or appended argument, never AGY global',async()=>{
    for(const kind of ['devin-local','claude-code','antigravity'] as const) {
      const {capabilities:c}=await fixture(kind),r=req(kind,c);
      if(kind==='antigravity') assert.throws(()=>planScopedSessionRead(r.binding,c,r.account,ROOT,NOW),/scoped/);
      else {
        const plan=planScopedSessionRead(r.binding,c,r.account,ROOT,NOW);
        assert.equal(plan.cwd,ROOT); assert.equal(plan.dispatchable,false);
        assert.deepEqual(plan.argv,kind==='devin-local'?['list','--format','json']:['agents','--json','--all','--cwd',ROOT]);
        assert.throws(()=>planScopedSessionRead(r.binding,c,r.account,'/different',NOW),/unverified/);
      }
    }
  });
  await test('resume exact adopted idle local session only; no latest or duplicate running',async()=>{
    for(const p of ['devin-local','claude-code','antigravity'] as const){
      const {capabilities:c}=await fixture(p);const r=req(p,c);const s=session(p);
      const planned=planLocalTurn({...r,session:s});
      assert.equal(planned.argv.includes(s.id),true);assert.equal(planned.dispatchable,false);
      assert.throws(()=>planLocalTurn({...r,session:{...s,state:'active'}}),/idle/);
      assert.throws(()=>planLocalTurn({...r,session:{...s,cwd:'/wrong'}}),/scoped/);
      assert.throws(()=>planLocalTurn({...r,session:{...s,accountSubject:'work'}}),/scoped/);
    }
  });
  await test('stop plan only for confirmed active Claude background session, no claim of completion',async()=>{
    const {capabilities:c}=await fixture('claude-code');const r=req('claude-code',c),s={...session('claude-code','active'),kind:'background-job' as const,id:'fixture-background-job'};
    assert.deepEqual(planClaudeStop(r.binding,c,r.account,s,true,NOW).argv,['stop',s.id]);
    assert.equal(planClaudeStop(r.binding,c,r.account,s,true,NOW).dispatchable,false);
    assert.throws(()=>planClaudeStop(r.binding,c,r.account,s,false,NOW),/authorized/);
    assert.throws(()=>planClaudeStop(r.binding,c,r.account,{...s,kind:'conversation'},true,NOW),/authorized/);
    assert.throws(()=>planClaudeStop(r.binding,c,r.account,{...s,state:'idle'},true,NOW),/authorized/);
  });
  console.log('CLI protocol:',passes,'fixture groups passed');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
