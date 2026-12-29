/**
 * Read/plan-only CLI capability seam; deliberately not registered as a RunnerAdapter.
 * No CLI model/session/auth commands are executed here. The injected probe may
 * request only read-only installed version/help. No credential files or raw output.
 */
export type CliProvider = 'devin-local' | 'devin-cloud' | 'claude-code' | 'antigravity';
export type HostPlatform = 'linux' | 'darwin' | 'win32';
export interface ProbeResponse { exitCode: number; stdout: string; }
export type ProbeQuery = readonly ['--version'] | readonly ['--help'] |
  readonly ['auth','--help'] | readonly ['login','--help'] |
  readonly ['usage','--help'] | readonly ['list','--help'] |
  readonly ['models','--help'] | readonly ['models','list','--help'] |
  readonly ['agents','--help'] | readonly ['stop','--help'] |
  readonly ['conversations','--help'] | readonly ['conversations','list','--help'] |
  readonly ['cloud','--help'] | readonly ['cloud','drs','--help'];
export interface CliProbeTransport {
  /** A fixed, trusted executable on the identified runner; host must correlate it to the account session. */
  probe(runnerId: string, executable: 'devin' | 'claude' | 'agy', query: ProbeQuery): Promise<ProbeResponse>;
}
export type ReadKind = 'account' | 'quota' | 'sessions' | 'models';
export interface ReadPlan { argv: readonly string[]; dispatchable: false; requiresExactCwd?: true; scopeMode?: 'process-cwd' | 'append-cwd-arg'; }
export interface CliCapabilities {
  provider: CliProvider; runnerId: string; platform: HostPlatform; detectedAtMs: number;
  version: string | null; installed: boolean;
  flags: readonly string[]; commands: readonly string[];
  reads: Partial<Record<ReadKind, ReadPlan>>;
  /** Supported by declarations + current docs. Still not evidence of live eligibility. */
  startFlagsPresent: boolean; resumeFlag: string | null; stopFlagPresent: boolean;
}
interface Help { flags: Set<string>; commands: Set<string>; }
function declared(help: string): Help {
  const result: Help = { flags: new Set(), commands: new Set() };
  let section = '';
  for (const line of help.split(/\r?\n/)) {
    const heading = /^\s*([A-Za-z ]+):\s*$/.exec(line);
    if (heading) { section = heading[1].trim().toLowerCase(); continue; }
    // Parse option declarations only; examples/prose mentioning flags do not advertise support.
    if (['options','flags','global options','global flags'].includes(section)) {
      const match = /^\s+((?:-{1,2}[\w-]+(?:[ ,|]+(?=-))?)+)(?:\s|=|<|\[|$)/.exec(line);
      if (match) for (const token of match[1].match(/--?[A-Za-z][\w-]*/g) || []) result.flags.add(token);
    }
    if (['commands','subcommands','available commands'].includes(section)) {
      const match = /^\s+([a-z][a-z0-9-]*)(?:\s{2,}|\s+[<\[]|$)/.exec(line);
      if (match) result.commands.add(match[1]);
    }
  }
  return result;
}
const commandFor = (p: CliProvider): 'devin' | 'claude' | 'agy' =>
  p === 'claude-code' ? 'claude' : p === 'antigravity' ? 'agy' : 'devin';
const all = (h: Help, ...flags: string[]) => flags.every(f=>h.flags.has(f));
const printFlag = (h: Help) => h.flags.has('-p') ? '-p' : h.flags.has('--print') ? '--print' : null;
const resumeFlag = (h: Help, p: CliProvider) =>
  h.flags.has(p === 'antigravity' ? '--conversation' : '--resume') ? (p === 'antigravity' ? '--conversation' : '--resume') :
    h.flags.has('-r') ? '-r' : null;
function id(v: unknown): v is string { return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(v); }
function scope(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 1024 && !/[\x00-\x1f]/.test(v) &&
    /^(?:[A-Za-z]:[\\/]|\/)/.test(v) && !/^[/\\]{2}/.test(v) && v !== '/' &&
    !/^[A-Za-z]:[\\/]$/.test(v) && !v.split(/[\\/]/).some(s=>s==='.'||s==='..');
}
function providerValid(p: unknown): p is CliProvider {
  return p==='devin-local'||p==='devin-cloud'||p==='claude-code'||p==='antigravity';
}
function planRead(argv: string[]): ReadPlan { return { argv, dispatchable: false }; }

/** No subcommand is probed unless its parent help actually declares it. */
export async function discoverCliCapabilities(transport: CliProbeTransport, provider: CliProvider,
  runnerId: string, platform: HostPlatform, now: () => number = Date.now): Promise<CliCapabilities> {
  if (!providerValid(provider) || !id(runnerId) || !['linux','darwin','win32'].includes(platform))
    throw new Error('Invalid CLI runner binding');
  const detectedAtMs = now();
  const executable = commandFor(provider);
  const probe = async (q: ProbeQuery): Promise<string | null> => {
    try {
      const r = await transport.probe(runnerId, executable, q);
      return r.exitCode === 0 && typeof r.stdout==='string' && r.stdout.length <= 256_000 ? r.stdout : null;
    } catch { return null; }
  };
  const rawVersion = await probe(['--version']);
  const version = rawVersion?.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0] || null;
  const raw = version ? await probe(['--help']) : null;
  const h = declared(raw || '');
  const installed = !!version && raw !== null;
  const reads: CliCapabilities['reads'] = {};
  let stopFlagPresent = false;
  const nested = async (name: string, query: ProbeQuery) =>
    h.commands.has(name) ? declared(await probe(query) || '') : declared('');
  if (installed && provider === 'devin-local') {
    const auth = await nested('auth',['auth','--help']);
    if (auth.commands.has('status')) reads.account = planRead(['auth','status']);
    const list = await nested('list',['list','--help']);
    if (list.flags.has('--format')) reads.sessions = { ...planRead(['list','--format','json']), requiresExactCwd:true, scopeMode:'process-cwd' };
    const models = await nested('models',['models','--help']);
    if (models.commands.has('list')) {
      const modelList = declared(await probe(['models','list','--help']) || '');
      if (modelList.flags.has('--format') && h.flags.has('--process-model'))
        reads.models = planRead(['models','list','--format','json','--process-model','in-process']);
    }
    // Devin quota is a local TUI /usage action, not an assumed headless 'usage' command.
  }
  if (installed && provider === 'devin-cloud') {
    const cloud = await nested('cloud',['cloud','--help']);
    if (cloud.commands.has('drs')) {
      const drs = declared(await probe(['cloud','drs','--help']) || '');
      if (drs.commands.has('whoami')) reads.account = planRead(['cloud','drs','whoami']);
    }
  }
  if (installed && provider === 'claude-code') {
    const auth = await nested('auth',['auth','--help']);
    if (auth.commands.has('status')) reads.account = planRead(['auth','status']);
    const agents = await nested('agents',['agents','--help']);
    if (all(agents,'--json','--all','--cwd')) reads.sessions = { ...planRead(['agents','--json','--all','--cwd']), requiresExactCwd:true, scopeMode:'append-cwd-arg' };
    // 'sessions' plan is a prefix; separately append an authorized canonical cwd.
    // /usage is interactive; never substitute a model prompt or Console API call.
    if (h.commands.has('stop')) stopFlagPresent = (await probe(['stop','--help'])) !== null;
  }
  if (installed && provider === 'antigravity') {
    const login = await nested('login',['login','--help']);
    if (login.flags.has('--status')) reads.account = planRead(['login','--status']);
    const usage = await nested('usage',['usage','--help']);
    if (usage.flags.has('--json')) reads.quota = planRead(['usage','--json']);
    const conversations = await nested('conversations',['conversations','--help']);
    // The global saved-conversation inventory may span projects and expose titles.
    // Even when declared, do not expose a list command until a scoped metadata
    // API (or equivalent separately verified filtering boundary) is available.
    if (conversations.commands.has('list')) await probe(['conversations','list','--help']);
  }
  let startFlagsPresent = false;
  if (installed && printFlag(h)) {
    if (provider === 'devin-local') startFlagsPresent = platform !== 'win32' &&
      all(h,'--sandbox','--process-model','--permission-mode','--model');
    if (provider === 'devin-cloud') startFlagsPresent = all(h,'--cloud');
    if (provider === 'claude-code') startFlagsPresent = all(h,'--model','--permission-mode','--max-turns','--output-format');
    if (provider === 'antigravity') startFlagsPresent = all(h,'--model','--sandbox','--mode','--settings','--output-format','--print-timeout');
  }
  return { provider, runnerId, platform, detectedAtMs, version, installed,
    flags: [...h.flags], commands: [...h.commands], reads,
    startFlagsPresent, resumeFlag: installed ? resumeFlag(h,provider) : null, stopFlagPresent };
}
export interface CliBinding {
  enabled?: boolean; provider: CliProvider; runnerId: string; accountSubject: string; plan: string;
  allowedRoots: readonly string[];
}
export interface AccountEvidence {
  provider: CliProvider; runnerId: string; subject: string; plan: string;
  auth: 'personal-subscription' | 'api-billing' | 'signed-out' | 'unknown';
  source: 'cli-auth-verified' | 'browser-verified' | 'unknown';
  observedAtMs: number;
}
export interface SessionEvidence {
  provider: CliProvider; runnerId: string; accountSubject: string; cwd: string; id: string;
  state: 'idle' | 'stopped' | 'active' | 'unknown'; observedAtMs: number;
  kind: 'conversation' | 'background-job';
  explicitlyAdopted: true;
}
export interface QuotaEvidence {
  provider: CliProvider; runnerId: string; accountSubject: string; observedAtMs: number;
  model: string; bucketId: string;
  billing: 'free-standard-local' | 'included-subscription';
  source: 'cli-verified' | 'account-ui-verified' | 'manual' | 'unknown';
  rateLimitAvailable: true; modelEntitlementVerified: true;
  windows: readonly { durationMins: number; usedPercent: number; resetsAtMs: number }[];
}
export interface BudgetLease {
  id: string; provider: CliProvider; runnerId: string; accountSubject: string; cwd: string;
  model: string; bucketId: string; expiresAtMs: number;
  atomicLeaseVerified: true;
  terminalHoldAndRenewVerified: true;
  windows: readonly { durationMins: number; othersReserved: number; requested: number; margin: number; cap: number }[];
}
export interface ExecutionProof {
  ownerAuthorized: true; isolatedRunnerVerified: true; sandboxVerified: true;
  extraSpendDisabledVerified: true; noCredentialOverridesVerified: true;
  noRetryAfterTimeoutVerified: true;
}
export interface ActionPlan {
  executable: 'devin'|'claude'|'agy'; argv: readonly string[]; cwd: string;
  dispatchable: false; reason: 'live-executor-not-integrated';
  timeoutMs: number;
  timeoutPolicy: 'hold-lease-and-reconcile-no-retry';
}
function fresh(at: number, now: number): boolean {
  return Number.isFinite(at) && Number.isFinite(now) && at <= now && now - at <= 60_000;
}
function between(n: number,min: number,max: number): boolean { return Number.isFinite(n)&&n>=min&&n<=max; }
function verifyScope(binding: CliBinding,c: CliCapabilities,a: AccountEvidence,cwd: string,now: number): void {
  if (binding.enabled !== true || !providerValid(binding.provider) || !id(binding.runnerId) ||
      !binding.accountSubject?.trim() || !binding.plan?.trim() ||
      c.provider!==binding.provider || c.runnerId!==binding.runnerId ||
      !c.installed || !c.version || !fresh(c.detectedAtMs,now) ||
      a.provider!==binding.provider || a.runnerId!==binding.runnerId || a.subject!==binding.accountSubject ||
      a.plan!==binding.plan || a.auth!=='personal-subscription' || a.source!=='cli-auth-verified' || !fresh(a.observedAtMs,now) ||
      !scope(cwd) || !binding.allowedRoots.includes(cwd))
    throw new Error('Disabled or unverified personal account, runner, capability or workspace');
}
function verifySession(b: CliBinding,s: SessionEvidence,cwd: string,now: number): void {
  if (s.provider!==b.provider||s.runnerId!==b.runnerId||s.accountSubject!==b.accountSubject||
      s.cwd!==cwd||!id(s.id)||s.id.startsWith('-')||s.explicitlyAdopted!==true||!fresh(s.observedAtMs,now))
    throw new Error('Session is not freshly scoped and explicitly adopted');
}
const LOCAL_TURN_TIMEOUT_MS = 300_000;
function verifyBudget(b: CliBinding,q: QuotaEvidence,l: BudgetLease,cwd: string,now: number): void {
  if (q.provider!==b.provider||q.runnerId!==b.runnerId||q.accountSubject!==b.accountSubject||
      !fresh(q.observedAtMs,now)||!['cli-verified','account-ui-verified'].includes(q.source)||q.rateLimitAvailable!==true||q.modelEntitlementVerified!==true||
      !id(q.model)||q.model.startsWith('-')||!id(q.bucketId)||/priority|lightning|ultrafast|fusion|adaptive|turbo|fast[-_]?mode/i.test(q.model)||
      l.provider!==b.provider||l.runnerId!==b.runnerId||l.accountSubject!==b.accountSubject||
      l.cwd!==cwd||l.model!==q.model||l.bucketId!==q.bucketId||!id(l.id)||
      l.atomicLeaseVerified!==true||l.terminalHoldAndRenewVerified!==true||
      !Number.isFinite(l.expiresAtMs)||l.expiresAtMs<now+LOCAL_TURN_TIMEOUT_MS)
    throw new Error('Unknown, stale or mismatched entitlement/reservation');
  if (b.provider==='devin-local') {
    // Verified standard local Free catalog only. Do not equate this with Cloud/Max credits.
    if (q.source!=='cli-verified'||q.billing!=='free-standard-local'||q.windows.length!==0||l.windows.length!==0)
      throw new Error('Local Devin requires verified free standard model, not cloud credits');
    return;
  }
  if (q.billing!=='included-subscription'||q.windows.length!==2||l.windows.length!==2)
    throw new Error('Both included-usage windows required');
  for (const duration of [300,10080]) {
    const w=q.windows.find(w=>w.durationMins===duration), r=l.windows.find(w=>w.durationMins===duration);
    if (!w||!r||!between(w.usedPercent,0,100)||!Number.isFinite(w.resetsAtMs)||w.resetsAtMs<=now||
        w.resetsAtMs>q.observedAtMs+duration*60_000+60_000||
        !between(r.othersReserved,0,100)||!between(r.requested,0.000001,100)||
        !between(r.margin,0.01,100)||!between(r.cap,0.01,95)||
        w.usedPercent+r.othersReserved+r.requested+r.margin>r.cap)
      throw new Error('Unknown, reset or over-cap included usage window');
  }
}
function makePlan(b: CliBinding,cwd: string,argv: string[],timeoutMs: number): ActionPlan {
  return { executable:commandFor(b.provider),argv,cwd,dispatchable:false,reason:'live-executor-not-integrated',timeoutMs,timeoutPolicy:'hold-lease-and-reconcile-no-retry' };
}
export function planLocalTurn(params: {
  binding: CliBinding; capabilities: CliCapabilities; account: AccountEvidence;
  quota: QuotaEvidence; lease: BudgetLease; proof: ExecutionProof;
  cwd: string; objective: string; session?: SessionEvidence; nowMs: number;
}): ActionPlan {
  const {binding:b,capabilities:c,account:a,quota:q,lease:l,proof:p,cwd,objective,session:s,nowMs:now}=params;
  verifyScope(b,c,a,cwd,now);
  if (b.provider==='devin-cloud') throw new Error('Cloud launch/resume requires a separate exact repository/organization, overage and remote lifecycle contract');
  if (p.ownerAuthorized!==true||p.isolatedRunnerVerified!==true||p.sandboxVerified!==true||
      p.extraSpendDisabledVerified!==true||p.noCredentialOverridesVerified!==true||p.noRetryAfterTimeoutVerified!==true)
    throw new Error('Sandbox or subscription-only execution proof missing');
  if (!c.startFlagsPresent) throw new Error('Installed CLI lacks required supported flags');
  if (b.provider==='devin-local'&&c.platform==='win32') throw new Error('Native Devin sandbox unavailable on Windows');
  if (typeof objective!=='string'||!objective.trim()||objective.length>32000||/^[\\/-]/.test(objective.trimStart())||objective.includes('\0'))
    throw new Error('Invalid bounded objective');
  verifyBudget(b,q,l,cwd,now);
  const h:Help={flags:new Set(c.flags),commands:new Set(c.commands)};
  const print=printFlag(h);
  if (!print) throw new Error('Missing print flag');
  let resume:string[]=[];
  if(s) {
    verifySession(b,s,cwd,now);
    if (s.kind!=='conversation'||!c.resumeFlag||!h.flags.has(c.resumeFlag)||c.resumeFlag!==resumeFlag(h,b.provider)||
        !(s.state==='idle'||(b.provider==='claude-code'&&s.state==='stopped')))
      throw new Error('Exact idle session no longer resumable');
    if(b.provider==='claude-code'&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s.id))
      throw new Error('Claude resume needs full conversation UUID');
    resume=[c.resumeFlag,s.id];
  }
  let argv:string[];
  if(b.provider==='devin-local') {
    if(!all(h,'--model','--sandbox','--process-model','--permission-mode')) throw new Error('Missing required local Devin flags');
    argv=['--process-model','in-process','--model',q.model,'--sandbox','--permission-mode','accept-edits',...resume,print,objective];
  } else if(b.provider==='claude-code') {
    if(!all(h,'--model','--permission-mode','--max-turns','--output-format')) throw new Error('Missing required Claude flags');
    argv=['--model',q.model,'--permission-mode','acceptEdits','--max-turns','5','--output-format','json',...resume,print,objective];
  } else {
    if(!all(h,'--model','--sandbox','--mode','--settings','--output-format','--print-timeout')) throw new Error('Missing required Antigravity flags');
    argv=['--model',q.model,'--sandbox','--mode','accept-edits','--settings',
      JSON.stringify({useG1Credits:false,modelProvider:''}),'--output-format','json','--print-timeout','300s',...(h.flags.has('--disable-slash-commands')?['--disable-slash-commands']:[]),...resume,print,objective];
  }
  return makePlan(b,cwd,argv,LOCAL_TURN_TIMEOUT_MS);
}
/** Exact working directory is part of the read plan, not an optional caller hint.
 * The future reader must strip provider preview/title/raw content before reporting.
 */
export function planScopedSessionRead(b: CliBinding,c:CliCapabilities,a:AccountEvidence,cwd:string,now:number): ActionPlan {
  verifyScope(b,c,a,cwd,now);
  const read=c.reads.sessions;
  if (!read||read.requiresExactCwd!==true) throw new Error('No verified scoped session inventory');
  if (b.provider==='devin-local'&&read.scopeMode==='process-cwd'&&
      read.argv.join(' ')==='list --format json')
    return makePlan(b,cwd,[...read.argv],15_000);
  if (b.provider==='claude-code'&&read.scopeMode==='append-cwd-arg'&&
      read.argv.join(' ')==='agents --json --all --cwd')
    return makePlan(b,cwd,[...read.argv,cwd],15_000);
  throw new Error('No verified scoped session inventory');
}
/** Only explicitly adopted Claude background stop is planned. Stop is not a cancellation receipt. */
export function planClaudeStop(b: CliBinding,c:CliCapabilities,a:AccountEvidence,s:SessionEvidence,
  ownerAuthorized: boolean, now: number): ActionPlan {
  verifyScope(b,c,a,s.cwd,now); verifySession(b,s,s.cwd,now);
  if (b.provider!=='claude-code'||!c.stopFlagPresent||!c.commands.includes('stop')||s.kind!=='background-job'||s.state!=='active'||ownerAuthorized!==true)
    throw new Error('Exact active Claude stop not authorized/supported');
  return makePlan(b,s.cwd,['stop',s.id],15_000);
}
