import assert from 'node:assert/strict';
import {
  CodexAppServerProtocol, parseCodexQuota, checkQuotaAllocation,
  type CodexReadMethod, type CodexReadTransport, type CodexBinding,
  type QuotaAllocation, type CodexPlan,
} from '../src/orchestrator/adapters/codexAppServerProtocol';

const NOW = 2_000_000_000_000;
const ROOT = '/synthetic/worktree';
const SCOPE = { cwd: ROOT, threadId: 'fixture-thread' };
const BINDING: CodexBinding = {
  enabled: true, planningEnabled: true, expectedEmail: 'fixture@example.invalid',
  expectedPlan: 'plus', workspaceRoots: [ROOT], ownedThreads: [SCOPE],
};
const account = () => ({ account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' }, requiresOpenaiAuth: true });
function bucket(id = 'codex', fiveHour = 35, weekly = 55) {
  return {
    limitId: id, rateLimitReachedType: null,
    primary: { windowDurationMins: 300, usedPercent: fiveHour, resetsAt: NOW / 1000 + 3000 },
    secondary: { windowDurationMins: 10080, usedPercent: weekly, resetsAt: NOW / 1000 + 6000 },
  };
}
const QUOTA_BINDING = { expectedEmail:BINDING.expectedEmail, expectedPlan:BINDING.expectedPlan,cwd:ROOT };
function limits() {
  return { rateLimits: bucket(), rateLimitsByLimitId: { codex: bucket() } };
}
function allocation(): QuotaAllocation {
  return {
    reservation: { id: 'fixture-reservation', accountEmail: BINDING.expectedEmail,
      plan: BINDING.expectedPlan, cwd: ROOT, model: 'fixture-model', limitId: 'codex',
      expiresAtMs: NOW + 600_000, atomicLeaseVerified: true },
    ownerAuthorized: true, isolatedRunnerVerified: true, extraSpendDisabledVerified: true,
    standardIncludedModelVerified: true, model: 'fixture-model', limitId: 'codex',
    fiveHour: { otherReservedPercent: 5, requestedPercent: 10, safetyMarginPercent: 5, ceilingPercent: 90 },
    weekly: { otherReservedPercent: 5, requestedPercent: 10, safetyMarginPercent: 5, ceilingPercent: 95 },
  };
}
class FakeTransport implements CodexReadTransport {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  accountResponse: unknown = account();
  accountQueue: unknown[] = [];
  quotaResponse: unknown = limits();
  handshakeResponse: unknown = { userAgent: 'synthetic-server' };
  failMethod?: CodexReadMethod;
  row: Record<string, unknown> = {
    id: SCOPE.threadId, cwd: ROOT, modelProvider: 'openai', status: { type: 'idle' },
    preview: 'sensitive transcript must not escape metadata', name: 'sensitive title',
  };
  turnResponse: unknown = { data: [{ id: 'fixture-turn', status: 'inProgress' }] };
  async request(method: CodexReadMethod, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === this.failMethod) throw new Error('synthetic-secret-provider-error');
    switch (method) {
      case 'initialize': return this.handshakeResponse;
      case 'account/read': return this.accountQueue.length ? this.accountQueue.shift() : this.accountResponse;
      case 'account/rateLimits/read': return this.quotaResponse;
      case 'thread/list': return { data: [this.row], nextCursor: null };
      case 'thread/read': return { thread: this.row };
      case 'thread/turns/list': return this.turnResponse;
      default: throw new Error('Unexpected non-read call');
    }
  }
  async notify(method: 'initialized', params: Record<string, unknown>): Promise<void> {
    this.calls.push({ method, params });
  }
}
function fixture(binding: CodexBinding = BINDING, forward = 0) {
  const fake = new FakeTransport();
  return { fake, adapter: new CodexAppServerProtocol(fake, binding, () => NOW + forward) };
}
function expectPlan(p: CodexPlan, method: CodexPlan['method'], fake: FakeTransport) {
  assert.equal(p.method, method);
  assert.equal(p.dispatchable, false);
  assert.equal(p.reason, 'live-executor-not-integrated');
  assert.equal(fake.calls.some(c => c.method === method), false);
}
let passes = 0;
async function test(label: string, run: () => void | Promise<void>) {
  await run();
  passes++;
  console.log('PASS', label);
}
async function run() {
  await test('default disabled with no transport traffic', async () => {
    const { fake, adapter } = fixture({ ...BINDING, enabled: undefined });
    await assert.rejects(adapter.readQuota('codex'), /disabled/);
    assert.equal(fake.calls.length, 0);
  });
  await test('read-only handshake once, no automatic OAuth refresh', async () => {
    const { fake, adapter } = fixture();
    const q = await adapter.readQuota('codex');
    assert.equal(q.fiveHour.usedPercent, 35); assert.equal(q.weekly.usedPercent, 55);
    await adapter.readQuota('codex');
    assert.equal(fake.calls.filter(c=>c.method === 'initialize').length, 1);
    assert.equal(fake.calls.filter(c=>c.method === 'initialized').length, 1);
    assert.ok(fake.calls.filter(c=>c.method==='account/read').every(c=>c.params.refreshToken===false));
  });
  await test('malformed handshake fails before account lookup', async () => {
    const { fake, adapter } = fixture();
    fake.handshakeResponse = {};
    await assert.rejects(adapter.readQuota('codex'), /handshake/);
    assert.deepEqual(fake.calls.map(c=>c.method), ['initialize']);
  });
  await test('different account, API key, unknown, work plan denied before quota', async () => {
    for (const wrong of [
      { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
      { account: null, requiresOpenaiAuth: true },
      { account: { type: 'chatgpt', email: 'wrong@example.invalid', planType: 'plus' }, requiresOpenaiAuth: true },
      { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'business' }, requiresOpenaiAuth: true },
      { ...account(), requiresOpenaiAuth: false },
    ]) {
      const { fake, adapter } = fixture();
      fake.accountResponse = wrong;
      await assert.rejects(adapter.readQuota('codex'));
      assert.equal(fake.calls.some(c=>c.method === 'account/rateLimits/read'), false);
    }
  });
  await test('account changes during read; result withheld', async () => {
    const { fake, adapter } = fixture();
    fake.accountQueue = [account(), { account: { type: 'apiKey' }, requiresOpenaiAuth: true }];
    await assert.rejects(adapter.readQuota('codex'), /binding/);
  });
  await test('provider error is sanitized', async () => {
    const { fake, adapter } = fixture();
    fake.failMethod = 'account/rateLimits/read';
    await assert.rejects(adapter.readQuota('codex'), (e: Error) =>
      e.message === 'Codex read request failed: account/rateLimits/read');
  });
  await test('unknown, missing, reached, expired and wrong bucket quota never zero', () => {
    const expired = bucket(); expired.secondary.resetsAt = NOW / 1000;
    for (const bad of [
      { rateLimits: { ...bucket(), secondary: null } },
      { rateLimits: { ...bucket(), primary: { ...bucket().primary, usedPercent: null } } },
      { rateLimits: expired },
      { rateLimits: { ...bucket(), rateLimitReachedType: 'weeklyLimit' } },
      { rateLimits: bucket('different') },
      { rateLimits: { ...bucket(), planType:'business' } },
      { rateLimits: bucket(), rateLimitsByLimitId:{codex:{...bucket(),planType:'pro'}} },
      { rateLimits: bucket(), rateLimitsByLimitId: { another: bucket('another') } },
      { rateLimits: { ...bucket(), primary: { ...bucket().primary, windowDurationMins: 60 } } },
    ]) assert.throws(()=>parseCodexQuota(bad,'codex',NOW,'plus'));
    const q = parseCodexQuota({ rateLimits: bucket() }, 'codex', NOW,'plus');
    assert.equal(q.weekly.durationMins, 10080);
  });
  await test('hard admission denies stale, reset, excessive reserved, unverified credit use', () => {
    const q = parseCodexQuota(limits(),'codex',NOW,'plus');
    checkQuotaAllocation(q,allocation(),NOW,QUOTA_BINDING);
    assert.throws(()=>checkQuotaAllocation(q,allocation(),NOW + 60_001,QUOTA_BINDING), /stale/);
    assert.throws(()=>checkQuotaAllocation(q,allocation(),NOW - 1,QUOTA_BINDING), /stale/);
    assert.throws(()=>checkQuotaAllocation(q,{ ...allocation(), extraSpendDisabledVerified: false } as unknown as QuotaAllocation,NOW,QUOTA_BINDING), /authorization/);
    assert.throws(()=>checkQuotaAllocation(q,{ ...allocation(), weekly: { ...allocation().weekly, otherReservedPercent: 40 } },NOW,QUOTA_BINDING), /ceiling/);
    assert.throws(()=>checkQuotaAllocation(q,{ ...allocation(), fiveHour: { ...allocation().fiveHour, ceilingPercent: 100 } },NOW,QUOTA_BINDING), /quota/);
    assert.throws(()=>checkQuotaAllocation(q,{ ...allocation(), fiveHour: { ...allocation().fiveHour, requestedPercent: 0 } },NOW,QUOTA_BINDING), /quota/);
    assert.throws(()=>checkQuotaAllocation(q,allocation(),NaN,QUOTA_BINDING), /quota/);
    assert.throws(()=>checkQuotaAllocation({...q,plan:'pro'},allocation(),NOW,QUOTA_BINDING), /Reservation/);
    assert.throws(()=>checkQuotaAllocation({...q,weekly:{...q.weekly,usedPercent:NaN}},allocation(),NOW,QUOTA_BINDING),/quota/);
    assert.throws(()=>checkQuotaAllocation({...q,fiveHour:{...q.fiveHour,resetsAtMs:NaN}},allocation(),NOW,QUOTA_BINDING),/quota/);
    assert.throws(()=>checkQuotaAllocation({...q,weekly:{...q.weekly,durationMins:300}},allocation(),NOW,QUOTA_BINDING),/duration/);
    for(const patch of [{ accountEmail:'other@example.invalid' },{plan:'pro'},{cwd:'/other'},{model:'other'},{limitId:'other'},{expiresAtMs:NOW}]) {
      const bad={...allocation(),reservation:{...allocation().reservation,...patch}} as QuotaAllocation;
      assert.throws(()=>checkQuotaAllocation(q,bad,NOW,QUOTA_BINDING),/Reservation/);
    }
    const exhausted = parseCodexQuota({ rateLimits: bucket('codex', 90, 90) }, 'codex',NOW,'plus');
    assert.throws(()=>checkQuotaAllocation(exhausted,allocation(),NOW,QUOTA_BINDING), /ceiling/);
  });
  await test('list/read exact scope, minimal metadata, broad or traversal rejected', async () => {
    const { fake, adapter } = fixture();
    const page = await adapter.listThreads(ROOT);
    assert.deepEqual(page, { threads: [{ id: SCOPE.threadId, cwd: ROOT, status: 'idle' }], nextCursor: null });
    assert.equal(fake.calls.find(c=>c.method==='thread/list')?.params.cwd, ROOT);
    assert.equal(fake.calls.find(c=>c.method==='thread/list')?.params.useStateDbOnly,true);
    assert.deepEqual(await adapter.readThread(SCOPE), page.threads[0]);
    assert.equal(fake.calls.find(c=>c.method==='thread/read')?.params.includeTurns, false);
    const before = fake.calls.length;
    await assert.rejects(adapter.listThreads('/shared'), /scope|bound/);
    await assert.rejects(adapter.listThreads(ROOT + '/../wrong'), /scope/);
    await assert.rejects(adapter.readThread({cwd:ROOT,threadId:'unadopted'}), /adopted/);
    assert.equal(fake.calls.length,before);
    fake.row.cwd='/different'; await assert.rejects(adapter.readThread(SCOPE), /mismatch/);
    fake.row.cwd=ROOT; fake.row.id='different-thread'; await assert.rejects(adapter.readThread(SCOPE), /identity/);
    fake.row.id=SCOPE.threadId; fake.row.modelProvider='alternate'; await assert.rejects(adapter.listThreads(ROOT), /provider/);
  });
  await test('plans disabled by default even if read enabled', async () => {
    const { fake, adapter } = fixture({ ...BINDING, planningEnabled: undefined });
    await assert.rejects(adapter.planNewThread(ROOT,allocation()), /disabled/);
    assert.equal(fake.calls.length,0);
  });
  await test('new thread and idle turn remain undispatched with standard tier and restricted network', async () => {
    const { fake, adapter } = fixture();
    expectPlan(await adapter.planNewThread(ROOT,allocation()), 'thread/start',fake);
    const p = await adapter.planTurn(SCOPE,'Run fixture tests',allocation());
    expectPlan(p,'turn/start',fake);
    assert.equal(p.params.threadId,SCOPE.threadId);
    assert.equal(p.params.serviceTierForTurn,'default');
    assert.equal(p.params.approvalPolicy,'on-request');
    assert.deepEqual(p.params.sandboxPolicy,{ type:'workspaceWrite',writableRoots:[ROOT],networkAccess:false });
    fake.row.status={type:'notLoaded'};
    expectPlan(await adapter.planResume(SCOPE),'thread/resume',fake);
    await assert.rejects(adapter.planTurn(SCOPE,'Next',allocation()),/idle/);
  });
  await test('unadopted thread, unknown status, wrong active turn and unverified steering denied', async () => {
    const { fake, adapter } = fixture();
    await assert.rejects(adapter.planTurn({ cwd:ROOT,threadId:'unadopted' },'Next',allocation()),/adopted/);
    fake.row.status={type:'active'};
    await assert.rejects(adapter.planSteer(SCOPE,'fixture-turn','Next',allocation()),/policy/);
    const a=allocation(); a.activeTurnPolicy={threadId:SCOPE.threadId,turnId:'fixture-turn',standardSandboxVerified:true};
    const p=await adapter.planSteer(SCOPE,'fixture-turn','Next',a);
    expectPlan(p,'turn/steer',fake); assert.equal(p.params.expectedTurnId,'fixture-turn');
    await assert.rejects(adapter.planInterrupt(SCOPE,'different'),/identity/);
    fake.turnResponse={data:[{id:'fixture-turn',status:'completed'}]};
    await assert.rejects(adapter.planInterrupt(SCOPE,'fixture-turn'),/identity/);
  });
  await test('exact interrupt plan allowed even if no quota, never claims cancelled', async () => {
    const { fake, adapter } = fixture();
    fake.quotaResponse=null; fake.row.status={type:'active'};
    const p=await adapter.planInterrupt(SCOPE,'fixture-turn');
    expectPlan(p,'turn/interrupt',fake);
    assert.deepEqual(p.params,{threadId:SCOPE.threadId,turnId:'fixture-turn'});
    assert.equal(fake.calls.some(c=>c.method==='account/rateLimits/read'), false);
  });
  console.log('Codex protocol:', passes, 'fixture groups passed');
}
run().catch(e=>{ console.error(e); process.exitCode=1; });
