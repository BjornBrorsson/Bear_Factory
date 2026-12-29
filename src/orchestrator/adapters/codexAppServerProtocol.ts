/**
 * Experimental Codex app-server protocol planning seam.
 * No process, credential store, login, billing or mutating RPC transport.
 * Not a RunnerAdapter: live dispatch requires a separately reviewed executor.
 * Protocol: https://developers.openai.com/codex/app-server/
 */
export type CodexReadMethod = 'initialize' | 'account/read' | 'account/rateLimits/read'
  | 'thread/list' | 'thread/read' | 'thread/turns/list';
export interface CodexReadTransport {
  /** Return only the matching JSON-RPC result; handle id correlation/errors externally. */
  request(method: CodexReadMethod, params: Record<string, unknown>): Promise<unknown>;
  notify(method: 'initialized', params: Record<string, unknown>): Promise<void>;
}
export type PersonalPlan = 'plus' | 'pro';
export interface CodexBinding {
  enabled?: boolean;
  planningEnabled?: boolean;
  /** supplied privately by operator, never committed or logged */
  expectedEmail: string;
  expectedPlan: PersonalPlan;
  /** Canonical, independently authorized local worktree paths, exact match only. */
  workspaceRoots: readonly string[];
  /** Explicitly adopted/Factory-owned durable threads, bound to their exact workspace. */
  ownedThreads?: readonly CodexScope[];
}
export interface CodexScope { cwd: string; threadId: string; }
export interface QuotaWindow {
  durationMins: number; usedPercent: number; resetsAtMs: number;
}
export interface CodexQuota {
  checkedAtMs: number; limitId: string; plan: PersonalPlan;
  fiveHour: QuotaWindow; weekly: QuotaWindow;
}
export interface ThreadMetadata {
  id: string; cwd: string; status: 'notLoaded' | 'idle' | 'systemError' | 'active';
}
export interface QuotaAllocation {
  /** Trusted coordinator evidence, not inferred from ticket text or available credits. */
  reservation: {
    id: string; accountEmail: string; plan: PersonalPlan; cwd: string;
    model: string; limitId: string; expiresAtMs: number; atomicLeaseVerified: true;
  };
  ownerAuthorized: true;
  isolatedRunnerVerified: true;
  extraSpendDisabledVerified: true;
  standardIncludedModelVerified: true;
  /** Required for steer, which cannot override an existing turn's model/tier/sandbox. */
  activeTurnPolicy?: { threadId: string; turnId: string; standardSandboxVerified: true };
  model: string;
  limitId: string;
  fiveHour: WindowAllocation;
  weekly: WindowAllocation;
}
export interface QuotaBinding {
  expectedEmail: string; expectedPlan: PersonalPlan; cwd: string;
}
export interface WindowAllocation {
  /** Already-held reservations OTHER than this one, in percentage points. */
  otherReservedPercent: number;
  requestedPercent: number;
  safetyMarginPercent: number;
  ceilingPercent: number;
}
export type PlannedMethod = 'thread/start' | 'thread/resume' | 'turn/start'
  | 'turn/steer' | 'turn/interrupt';
export interface CodexPlan {
  method: PlannedMethod;
  params: Record<string, unknown>;
  /** Plans are NOT authorization, execution, or receipts. */
  dispatchable: false;
  reason: 'live-executor-not-integrated';
}
type Dict = Record<string, unknown>;
const obj = (x: unknown): Dict => {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('Invalid Codex protocol response');
  return x as Dict;
};
function requireId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,160}$/.test(id)) throw new Error('Invalid scoped identifier');
  return id;
}
function finite(x: unknown, min: number, max: number): number {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) throw new Error('Invalid or unknown quota');
  return x;
}
function safeRoot(cwd: unknown): string {
  if (typeof cwd !== 'string' || cwd.length > 1024 || /[\x00-\x1f]/.test(cwd) ||
      !(/^(?:[A-Za-z]:[\\/]|\/)/.test(cwd)) ||
      /^[/\\]{2}/.test(cwd) || cwd === '/' || /^[A-Za-z]:[\\/]$/.test(cwd) ||
      cwd.split(/[\\/]/).some(s => s === '..' || s === '.')) throw new Error('Invalid workspace scope');
  return cwd;
}
function validatedWindow(raw: unknown, checkedAtMs: number): QuotaWindow {
  const w = obj(raw);
  const durationMins = finite(w.windowDurationMins, 1, 10080);
  const usedPercent = finite(w.usedPercent, 0, 100);
  const resetsAtMs = finite(w.resetsAt, 1, Math.floor(Number.MAX_SAFE_INTEGER / 1000)) * 1000;
  if (!Number.isInteger(durationMins) || !Number.isSafeInteger(resetsAtMs) ||
      resetsAtMs <= checkedAtMs || resetsAtMs > checkedAtMs + durationMins * 60_000 + 60_000)
    throw new Error('Quota reset unknown or outside expected window');
  return { durationMins, usedPercent, resetsAtMs };
}

/** Unknown, absent, ambiguous and stale windows are denied, not interpreted as zero. */
export function parseCodexQuota(raw: unknown, limitId: string, checkedAtMs: number, expectedPlan: PersonalPlan): CodexQuota {
  requireId(limitId);
  finite(checkedAtMs, 1, Number.MAX_SAFE_INTEGER);
  if (expectedPlan !== 'plus' && expectedPlan !== 'pro') throw new Error('Invalid expected personal plan');
  const r = obj(raw);
  // When the multi-bucket view exists it is authoritative, never guess from another bucket.
  const bucket = r.rateLimitsByLimitId === undefined || r.rateLimitsByLimitId === null
    ? obj(r.rateLimits) : obj(obj(r.rateLimitsByLimitId)[limitId]);
  if (bucket.planType !== undefined && bucket.planType !== expectedPlan)
    throw new Error('Quota reported plan does not match bound personal plan');
  if (r.rateLimits !== undefined && r.rateLimits !== null) {
    const legacy = obj(r.rateLimits);
    if (legacy.planType !== undefined && legacy.planType !== expectedPlan)
      throw new Error('Quota legacy reported plan does not match bound personal plan');
  }
  if (bucket.limitId !== limitId || (bucket.rateLimitReachedType !== null && bucket.rateLimitReachedType !== undefined))
    throw new Error('Requested Codex quota unavailable or rate-limit reached');
  const windows = [validatedWindow(bucket.primary, checkedAtMs), validatedWindow(bucket.secondary, checkedAtMs)];
  const fiveHour = windows.find(w => w.durationMins === 300);
  const weekly = windows.find(w => w.durationMins === 10080);
  if (!fiveHour || !weekly) throw new Error('Expected five-hour and weekly quota unavailable');
  return { checkedAtMs, limitId, plan: expectedPlan, fiveHour, weekly };
}

function checkWindow(window: QuotaWindow, allocation: WindowAllocation,
  durationMins: number, checkedAtMs: number, nowMs: number): void {
  if (window.durationMins !== durationMins) throw new Error('Unexpected quota duration');
  finite(window.usedPercent, 0, 100);
  finite(window.resetsAtMs, 1, Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(window.resetsAtMs) || window.resetsAtMs <= nowMs ||
     window.resetsAtMs > checkedAtMs + durationMins * 60_000 + 60_000)
    throw new Error('Unknown or invalid quota reset');
  const reserved = finite(allocation.otherReservedPercent, 0, 100);
  const requested = finite(allocation.requestedPercent, 0.000001, 100);
  const margin = finite(allocation.safetyMarginPercent, 0.01, 100);
  const ceiling = finite(allocation.ceilingPercent, 0.01, 95);
  if (window.usedPercent + reserved + requested + margin > ceiling) throw new Error('Included usage reservation exceeds window ceiling');
}
/** An admission bound only, not a provider-enforced maximum for an in-flight turn. */
export function checkQuotaAllocation(quota: CodexQuota, allocation: QuotaAllocation, nowMs: number, binding: QuotaBinding): void {
  finite(nowMs, 1, Number.MAX_SAFE_INTEGER);
  finite(quota.checkedAtMs, 1, Number.MAX_SAFE_INTEGER);
  requireId(allocation.model);
  requireId(allocation.limitId);
  const reservation = allocation.reservation;
  requireId(reservation.id);
  if (typeof binding.expectedEmail !== 'string' || !binding.expectedEmail.trim() ||
      (binding.expectedPlan !== 'plus' && binding.expectedPlan !== 'pro') ||
      reservation.accountEmail !== binding.expectedEmail ||
      reservation.plan !== binding.expectedPlan || quota.plan !== binding.expectedPlan || reservation.cwd !== safeRoot(binding.cwd) ||
      reservation.model !== allocation.model || reservation.limitId !== allocation.limitId ||
      reservation.atomicLeaseVerified !== true || !Number.isFinite(reservation.expiresAtMs) ||
      reservation.expiresAtMs <= nowMs)
    throw new Error('Reservation is not bound to exact account, plan, workspace, model and current lease');
  if (allocation.ownerAuthorized !== true || allocation.isolatedRunnerVerified !== true ||
      allocation.extraSpendDisabledVerified !== true || allocation.standardIncludedModelVerified !== true ||
      quota.limitId !== allocation.limitId) throw new Error('Missing subscription-only dispatch authorization');
  if (nowMs < quota.checkedAtMs || nowMs - quota.checkedAtMs > 60_000 ||
      nowMs >= quota.fiveHour.resetsAtMs || nowMs >= quota.weekly.resetsAtMs)
    throw new Error('Quota snapshot stale or reset; re-read');
  checkWindow(quota.fiveHour, allocation.fiveHour, 300, quota.checkedAtMs, nowMs);
  checkWindow(quota.weekly, allocation.weekly, 10080, quota.checkedAtMs, nowMs);
}
function metadata(raw: unknown, expectedCwd: string): ThreadMetadata {
  const t = obj(raw);
  const id = requireId(t.id);
  if (safeRoot(t.cwd) !== expectedCwd || t.modelProvider !== 'openai')
    throw new Error('Thread workspace or model provider mismatch');
  const status = obj(t.status).type;
  if (status !== 'notLoaded' && status !== 'idle' && status !== 'systemError' && status !== 'active')
    throw new Error('Unknown thread status');
  return { id, cwd: expectedCwd, status };
}
function plan(method: PlannedMethod, params: Record<string, unknown>): CodexPlan {
  return { method, params, dispatchable: false, reason: 'live-executor-not-integrated' };
}
function input(text: string): { type: 'text'; text: string }[] {
  if (typeof text !== 'string' || !text.trim() || text.length > 32_000) throw new Error('Invalid bounded turn input');
  return [{ type: 'text', text }];
}
export class CodexAppServerProtocol {
  private readonly transport: CodexReadTransport;
  private readonly binding: CodexBinding;
  private readonly now: () => number;
  private handshake?: Promise<void>;
  constructor(transport: CodexReadTransport, binding: CodexBinding, now: () => number = Date.now) {
    this.transport = transport;
    this.binding = { ...binding, workspaceRoots: [...binding.workspaceRoots],
      ownedThreads: binding.ownedThreads?.map(scope => ({ ...scope })) };
    this.now = now;
  }
  private async request(method: CodexReadMethod, params: Record<string, unknown>): Promise<unknown> {
    try { return await this.transport.request(method, params); }
    catch { throw new Error('Codex read request failed: ' + method); }
  }
  private async connect(): Promise<void> {
    if (this.binding.enabled !== true) throw new Error('Codex protocol disabled');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.binding.expectedEmail) ||
        (this.binding.expectedPlan !== 'plus' && this.binding.expectedPlan !== 'pro'))
      throw new Error('Explicit personal ChatGPT account binding required');
    if (!this.handshake) this.handshake = (async () => {
      const r = obj(await this.request('initialize', {
        clientInfo: { name: 'bear_factory', title: 'Bear Factory', version: '0.1.0' },
      }));
      if (typeof r.userAgent !== 'string' || !r.userAgent) throw new Error('Invalid Codex handshake');
      try { await this.transport.notify('initialized', {}); }
      catch { throw new Error('Codex initialization notification failed'); }
    })();
    await this.handshake;
  }
  private async verifyAccount(): Promise<void> {
    await this.connect();
    const r = obj(await this.request('account/read', { refreshToken: false }));
    const a = obj(r.account);
    if (r.requiresOpenaiAuth !== true || a.type !== 'chatgpt' ||
        typeof a.email !== 'string' || a.email.toLowerCase() !== this.binding.expectedEmail.toLowerCase() ||
        a.planType !== this.binding.expectedPlan) throw new Error('Personal ChatGPT account binding mismatch');
  }
  private scope(cwd: string): string {
    if (!this.binding.workspaceRoots.includes(safeRoot(cwd))) throw new Error('Workspace not explicitly bound');
    return cwd;
  }
  async readQuota(limitId: string): Promise<CodexQuota> {
    requireId(limitId);
    await this.verifyAccount();
    const started = this.now();
    const raw = await this.request('account/rateLimits/read', {});
    const result = parseCodexQuota(raw, limitId, started, this.binding.expectedPlan);
    await this.verifyAccount();
    if (this.now() < started || this.now() - started > 60_000) throw new Error('Quota read timed out');
    return result;
  }
  async listThreads(cwd: string, cursor?: string): Promise<{ threads: ThreadMetadata[]; nextCursor: string | null }> {
    this.scope(cwd);
    await this.verifyAccount();
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.length || cursor.length > 4096))
      throw new Error('Invalid pagination cursor');
    const r = obj(await this.request('thread/list', {
      cwd, limit: 50, archived: false, modelProviders: ['openai'],
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], useStateDbOnly: true,
      ...(cursor === undefined ? {} : { cursor }),
    }));
    if (!Array.isArray(r.data) || r.data.length > 50 ||
        (r.nextCursor !== null && (typeof r.nextCursor !== 'string' || r.nextCursor.length > 4096 || !r.nextCursor)))
      throw new Error('Invalid scoped thread page');
    const threads = r.data.map(t => metadata(t, cwd));
    await this.verifyAccount();
    return { threads, nextCursor: r.nextCursor as string | null };
  }
  async readThread(scope: CodexScope): Promise<ThreadMetadata> {
    this.owned(scope);
    await this.verifyAccount();
    const r = obj(await this.request('thread/read', { threadId: scope.threadId, includeTurns: false }));
    const t = metadata(r.thread, scope.cwd);
    if (t.id !== scope.threadId) throw new Error('Thread identity mismatch');
    await this.verifyAccount();
    return t;
  }
  private async activeTurn(scope: CodexScope, expectedTurnId: string): Promise<void> {
    requireId(expectedTurnId);
    const t = await this.readThread(scope);
    if (t.status !== 'active') throw new Error('Thread not active');
    const r = obj(await this.request('thread/turns/list', {
      threadId: t.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }));
    if (!Array.isArray(r.data) || r.data.length !== 1) throw new Error('Active turn unavailable');
    const turn = obj(r.data[0]);
    if (turn.id !== expectedTurnId || turn.status !== 'inProgress') throw new Error('Active turn identity mismatch');
    await this.verifyAccount();
  }
  private allowPlanning(): void {
    if (this.binding.planningEnabled !== true || this.binding.enabled !== true)
      throw new Error('Codex mutation planning disabled');
  }
  private owned(scope: CodexScope): void {
    this.scope(scope.cwd);
    requireId(scope.threadId);
    if (!this.binding.ownedThreads?.some(t => t.threadId === scope.threadId && t.cwd === scope.cwd))
      throw new Error('Thread not explicitly adopted for Factory planning');
  }
  private async admission(allocation: QuotaAllocation, cwd: string): Promise<void> {
    const quota = await this.readQuota(allocation.limitId);
    checkQuotaAllocation(quota, allocation, this.now(), { expectedEmail: this.binding.expectedEmail,
      expectedPlan: this.binding.expectedPlan, cwd });
  }
  async planNewThread(cwd: string, allocation: QuotaAllocation): Promise<CodexPlan> {
    this.allowPlanning();
    this.scope(cwd);
    await this.admission(allocation, cwd);
    return plan('thread/start', { cwd, model: allocation.model, approvalPolicy: 'on-request',
      sandbox: 'workspace-write', serviceName: 'bear_factory' });
  }
  async planResume(scope: CodexScope): Promise<CodexPlan> {
    this.allowPlanning();
    this.owned(scope);
    const t = await this.readThread(scope);
    if (t.status !== 'notLoaded') throw new Error('Only unloaded bound threads may be planned for resume');
    return plan('thread/resume', { threadId: t.id, excludeTurns: true });
  }
  async planTurn(scope: CodexScope, text: string, allocation: QuotaAllocation): Promise<CodexPlan> {
    this.allowPlanning();
    this.owned(scope);
    const t = await this.readThread(scope);
    if (t.status !== 'idle') throw new Error('Thread must be idle before planning a new turn');
    await this.admission(allocation, t.cwd);
    return plan('turn/start', { threadId: t.id, cwd: t.cwd, input: input(text), model: allocation.model,
      approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite',
        writableRoots: [t.cwd], networkAccess: false }, serviceTierForTurn: 'default' });
  }
  async planSteer(scope: CodexScope, turnId: string, text: string, allocation: QuotaAllocation): Promise<CodexPlan> {
    this.allowPlanning();
    this.owned(scope);
    if (allocation.activeTurnPolicy?.threadId !== scope.threadId ||
        allocation.activeTurnPolicy?.turnId !== turnId || allocation.activeTurnPolicy?.standardSandboxVerified !== true)
      throw new Error('Existing turn model, tier and sandbox policy not verified');
    await this.activeTurn(scope, turnId);
    await this.admission(allocation, scope.cwd);
    return plan('turn/steer', { threadId: scope.threadId, expectedTurnId: turnId, input: input(text) });
  }
  /** Stopping an exact active turn must remain possible when quota is exhausted. */
  async planInterrupt(scope: CodexScope, turnId: string): Promise<CodexPlan> {
    this.allowPlanning();
    this.owned(scope);
    await this.activeTurn(scope, turnId);
    return plan('turn/interrupt', { threadId: scope.threadId, turnId });
  }
}
