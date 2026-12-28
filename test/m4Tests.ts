import * as fs from 'fs';
import * as path from 'path';
import { DependencyScheduler } from '../src/orchestrator/scheduler/dependencyScheduler';
import { ConcurrencyQueue } from '../src/orchestrator/scheduler/concurrencyQueue';
import { AutonomousProfileManager } from '../src/orchestrator/scheduler/autonomousProfile';
import { ClineManagedAdapter } from '../src/orchestrator/adapters/clineAdapter';
import { CopilotCliAdapter } from '../src/orchestrator/adapters/copilotCliAdapter';
import { DevinCliAdapter } from '../src/orchestrator/adapters/devinCliAdapter';
import { AntigravityManagedAdapter } from '../src/orchestrator/adapters/antigravityAdapter';
import { OrchestratorDaemon } from '../src/orchestrator/daemon/orchestratorDaemon';
import { DaemonClient } from '../src/orchestrator/daemon/daemonClient';
import { runCli } from '../src/orchestrator/cli/orchestratorCli';
import { FakeDeterministicAdapter } from './fixtures/fakeAdapter';
import { Ticket } from '../src/types';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runM4Tests() {
  console.log('=== Running Milestone M4 Integration Tests ===');

  const testRoot = path.join(__dirname, '..', 'scratch', 'm4-test-workspace');
  fs.mkdirSync(testRoot, { recursive: true });

  // --- Test 1: Dependency Scheduler & Topological DAG Ordering (ORCH-017) ---
  console.log('\n--- Test 1: Dependency Scheduler & DAG Ordering ---');
  const ticketA: Ticket = {
    id: 'TICK-A',
    title: 'Core Architecture',
    status: 'Ready',
    column: 'Ready',
    priority: 'P1',
    dependsOn: [],
    filePath: '/tmp/a.md'
  };
  const ticketB: Ticket = {
    id: 'TICK-B',
    title: 'Database Layer',
    status: 'Ready',
    column: 'Ready',
    priority: 'P1',
    dependsOn: ['TICK-A'],
    filePath: '/tmp/b.md'
  };
  const ticketC: Ticket = {
    id: 'TICK-C',
    title: 'API Endpoints',
    status: 'Ready',
    column: 'Ready',
    priority: 'P2',
    dependsOn: ['TICK-B'],
    filePath: '/tmp/c.md'
  };

  const ticketsMap = new Map<string, Ticket[]>();
  ticketsMap.set('board-alpha', [ticketA, ticketB, ticketC]);

  // Initially only TICK-A has all dependencies met
  const readyInitially = DependencyScheduler.getReadyTasks(ticketsMap, new Set());
  assert(readyInitially.length === 1, 'Only TICK-A should be ready initially');
  assert(readyInitially[0].ticket.id === 'TICK-A', 'Ready task must be TICK-A');

  // Once TICK-A completed, TICK-B becomes ready
  const readyAfterA = DependencyScheduler.getReadyTasks(ticketsMap, new Set(['TICK-A']));
  assert(readyAfterA.length === 1, 'Only TICK-B should be ready after TICK-A');
  assert(readyAfterA[0].ticket.id === 'TICK-B', 'Ready task must be TICK-B');

  // Topological sorting verification
  const order = DependencyScheduler.computeTopologicalOrder([ticketC, ticketA, ticketB]);
  assert(order[0] === 'TICK-A' && order[1] === 'TICK-B' && order[2] === 'TICK-C', 'Topological sort must order A -> B -> C');

  // Cycle detection
  const cyclicA: Ticket = { id: 'CYC-A', title: 'A', status: 'Ready', column: 'Ready', priority: 'P1', dependsOn: ['CYC-B'], filePath: '' };
  const cyclicB: Ticket = { id: 'CYC-B', title: 'B', status: 'Ready', column: 'Ready', priority: 'P1', dependsOn: ['CYC-A'], filePath: '' };
  let cycleThrew = false;
  try {
    DependencyScheduler.computeTopologicalOrder([cyclicA, cyclicB]);
  } catch (e: any) {
    cycleThrew = true;
    assert(e.message.includes('Cyclic dependency'), 'Cycle detection must report cyclic dependency');
  }
  assert(cycleThrew, 'Cycle detection must throw for circular dependencies');
  console.log('✓ Multi-board dependency resolution and DAG ordering verified.');

  // --- Test 2: Fair-Share Concurrency Queue (ORCH-017) ---
  console.log('\n--- Test 2: Fair-Share Concurrency Queue & Pause/Resume ---');
  const queue = new ConcurrencyQueue({ maxGlobalWorkers: 2, maxWorkersPerBoard: 1 });

  assert(queue.canDispatch('board-1') === true, 'Board 1 should be dispatchable');
  assert(queue.acquireSlot('board-1') === true, 'Acquiring slot for Board 1 should succeed');
  assert(queue.canDispatch('board-1') === false, 'Board 1 should NOT be dispatchable (exceeds max 1 per board)');
  assert(queue.canDispatch('board-2') === true, 'Board 2 should be dispatchable (global active: 1 < 2)');

  assert(queue.acquireSlot('board-2') === true, 'Acquiring slot for Board 2 should succeed');
  assert(queue.canDispatch('board-3') === false, 'Global limit reached (2/2 active)');

  // Release board 1 slot
  queue.releaseSlot('board-1');
  assert(queue.canDispatch('board-1') === true, 'Board 1 can dispatch again after release');

  // Pause queue
  queue.pause();
  assert(queue.canDispatch('board-1') === false, 'Paused queue blocks all dispatch');
  assert(queue.selectNextTask(readyInitially) === null, 'selectNextTask returns null when paused');

  // Resume queue
  queue.resume();
  assert(queue.canDispatch('board-1') === true, 'Resumed queue permits dispatch');
  queue.releaseSlot('board-2'); // reset
  console.log('✓ Fair-share concurrency limits and pause/resume controls verified.');

  // --- Test 3: Additional Runner Adapters (ORCH-019) ---
  console.log('\n--- Test 3: Validated Runner Adapters (Cline, Copilot CLI, Devin CLI) ---');
  const clineAdapter = new ClineManagedAdapter('cline');
  assert(clineAdapter.name === 'cline', 'Cline adapter name correct');
  assert(clineAdapter.tier === 'managed', 'Cline adapter tier is managed');

  const copilotAdapter = new CopilotCliAdapter('gh');
  assert(copilotAdapter.name === 'github-copilot-cli', 'Copilot CLI adapter name correct');

  const devinAdapter = new DevinCliAdapter('devin');
  assert(devinAdapter.name === 'devin-cli', 'Devin CLI adapter name correct');

  const { devinLocalArgs, hasFreeModel } = await import('../src/orchestrator/adapters/devinCliAdapter');
  assert(hasFreeModel({ families: [{ models: [{ model_uid: 'swe-2-1-medium', cost_tier: 'Free' }] }] }, 'swe-2-1-medium'), 'Current account explicitly identifies free model');
  assert(!hasFreeModel({ families: [{ models: [{ model_uid: 'swe-2-1-medium', cost_tier: 'Paid' }] }] }, 'swe-2-1-medium'), 'Paid catalog entry is rejected');
  const prompt = 'Fix the test\nDo not publish anything; "quotes" remain literal.';
  const argv = devinLocalArgs('swe-2.1-high', prompt);
  assert(argv.includes('--process-model') && argv.includes('in-process') && argv.includes('--model') && argv[argv.length - 1] === prompt && !argv.includes('--cloud'), 'Explicit bounded local CLI args preserve prompt without shell expansion');
  for (const model of ['', 'adaptive', 'swe-2.1-ultrafast']) {
    let refused = false;
    try { devinLocalArgs(model, prompt); } catch { refused = true; }
    assert(refused, 'Unverified selector or excluded model refused');
  }
  let missingModelRefused = false;
  try { await devinAdapter.start({ticketId:'FAKE',attemptId:'FAKE',objective:'Do not execute',workspaceRoot:testRoot,role:'worker'}); } catch { missingModelRefused = true; }
  assert(missingModelRefused, 'Adapter without configured model cannot launch');
  const { ManagedProcessAdapter } = await import('../src/orchestrator/adapters/managedProcessAdapter');
  const timed = new ManagedProcessAdapter('test-timeout','test-timeout',{executable:process.execPath,argsTemplate:['-e','setTimeout(()=>{},10000)'],timeoutMs:100});
  const proc = await timed.start({ticketId:'FAKE',attemptId:'FAKE-TIME',objective:'Timeout fixture',workspaceRoot:testRoot,role:'worker'});
  const stopped = await timed.collectResult(proc.executionId);
  assert(!stopped.success && stopped.exitCode === 124, 'Owned local test subprocess is stopped at timeout');


  const antigravityAdapter = new AntigravityManagedAdapter('agy');
  assert(antigravityAdapter.name === 'Antigravity CLI', 'Antigravity adapter name correct');
  assert(antigravityAdapter.tier === 'managed', 'Antigravity adapter tier is managed');
  console.log('✓ Additional runner adapters instantiated and configured.');

  // --- Test 4: Bounded Autonomous Execution Profile & Safeguards (ORCH-020) ---
  console.log('\n--- Test 4: Bounded Autonomous Execution Profile & Safeguards ---');
  const profileMgr = new AutonomousProfileManager({
    profile: 'bounded-autonomous',
    maxBatchCeilingCurrency: 5.0,
    batchCurrency: 'EUR',
    circuitBreakerThreshold: 3,
    maxCompletedTickets: 2
  });

  // Pre-dispatch budget bounding: €1.00 allowed
  const check1 = profileMgr.canDispatchNext(1.0);
  assert(check1.allowed === true, 'Dispatch under budget ceiling allowed');
  const zeroProfile = new AutonomousProfileManager({ profile: 'bounded-autonomous', maxBatchCeilingCurrency: 0 });
  assert(!zeroProfile.canDispatchNext(0.01).allowed, 'Zero is a hard budget ceiling');
  assert(!zeroProfile.canDispatchNext(NaN).allowed, 'Invalid cost fails closed');

  // Over budget ceiling: €6.00 requested with €5.00 cap
  const checkOver = profileMgr.canDispatchNext(6.0);
  assert(checkOver.allowed === false, 'Dispatch exceeding batch budget ceiling blocked');
  assert(checkOver.reason?.includes('Batch ceiling reached') === true, 'Reason mentions batch ceiling');

  // Invariant: Routine worker-to-lead escalations DO NOT increment failure count or trip breaker
  profileMgr.recordTaskOutcome({
    ticketId: 'TICK-ESC-01',
    attemptId: 'att-01',
    success: false,
    actualSpent: 0.5,
    wasRoutineEscalation: true
  });
  assert(profileMgr.getStatus().consecutiveFailures === 0, 'Routine escalation must NOT increment terminal failure count');

  // Terminal failures: 3 consecutive terminal failures trip circuit breaker
  profileMgr.recordTaskOutcome({
    ticketId: 'TICK-FAIL-01',
    attemptId: 'att-f1',
    success: false,
    actualSpent: 0.5,
    wasRoutineEscalation: false,
    terminalFailureReason: 'Compilation failed unrecoverably'
  });
  profileMgr.recordTaskOutcome({
    ticketId: 'TICK-FAIL-02',
    attemptId: 'att-f2',
    success: false,
    actualSpent: 0.5,
    wasRoutineEscalation: false,
    terminalFailureReason: 'Git conflict on main'
  });
  assert(profileMgr.canDispatchNext(1.0).allowed === true, 'Still allowed at 2 failures');

  profileMgr.recordTaskOutcome({
    ticketId: 'TICK-FAIL-03',
    attemptId: 'att-f3',
    success: false,
    actualSpent: 0.5,
    wasRoutineEscalation: false,
    terminalFailureReason: 'Uncaught segfault'
  });

  const breakerCheck = profileMgr.canDispatchNext(1.0);
  assert(breakerCheck.allowed === false, 'Circuit breaker must trip after 3 terminal failures');
  assert(breakerCheck.reason?.includes('Circuit breaker tripped') === true, 'Reason states circuit breaker tripped');
  assert(profileMgr.getInterventionQueue().length === 3, 'Intervention queue must record 3 blocked items');
  console.log('✓ Autonomous profile safeguards: budget ceiling, circuit breaker, and intervention queue verified.');

  // --- Test 5: Headless Runtime Daemon & Standalone CLI (ORCH-018) ---
  console.log('\n--- Test 5: Headless Runtime Daemon & Standalone CLI ---');
  const daemonRoot = path.join(testRoot, 'daemon-ws');
  fs.mkdirSync(daemonRoot, { recursive: true });

  const fakeAdapter = new FakeDeterministicAdapter('fake-daemon-worker', 'worker');
  const daemon = new OrchestratorDaemon({
    workspaceRoot: daemonRoot,
    defaultAdapter: fakeAdapter
  });

  const daemonInfo = await daemon.start(0);
  assert(daemonInfo.port > 0, 'Daemon must listen on an ephemeral port');
  assert(fs.existsSync(daemon.getDaemonInfoPath()), 'daemon.json must be written to runtime dir');

  const client = new DaemonClient(daemonRoot);
  const isRunning = await client.isDaemonRunning();
  assert(isRunning === true, 'DaemonClient must verify daemon is running');

  // Status check over IPC
  const status = await client.getStatus();
  assert(status.running === true, 'Status reports daemon running');
  assert(status.scheduler.paused === false, 'Queue initially unpaused');

  // Pause / Resume over IPC
  await client.pause();
  const pausedStatus = await client.getStatus();
  assert(pausedStatus.scheduler.paused === true, 'Queue pause propagated over IPC');

  await client.resume();
  const resumedStatus = await client.getStatus();
  assert(resumedStatus.scheduler.paused === false, 'Queue resume propagated over IPC');

  // Standalone CLI testing
  const cliStatus = await runCli(['status'], daemonRoot);
  assert(cliStatus.exitCode === 0, 'CLI status command succeeds');
  assert(cliStatus.output.includes('Daemon PID:'), 'CLI output contains daemon PID');

  const cliJson = await runCli(['status', '--json'], daemonRoot);
  assert(cliJson.exitCode === 0, 'CLI JSON status succeeds');
  const parsedJson = JSON.parse(cliJson.output);
  assert(parsedJson.running === true, 'CLI JSON status reports running: true');

  const cliPause = await runCli(['pause'], daemonRoot);
  assert(cliPause.exitCode === 0, 'CLI pause command succeeds');

  const cliResume = await runCli(['resume'], daemonRoot);
  assert(cliResume.exitCode === 0, 'CLI resume command succeeds');

  // Graceful shutdown
  await daemon.shutdown();
  assert(!fs.existsSync(daemon.getDaemonInfoPath()), 'daemon.json must be removed after graceful shutdown');
  const runningAfterShutdown = await client.isDaemonRunning();
  assert(runningAfterShutdown === false, 'DaemonClient reports stopped after shutdown');
  console.log('✓ Headless runtime daemon, IPC client, and standalone CLI verified.');


  // --- Test 6: Actual CLI process lifecycle and safe read-only multi-board plan ---
  const cliRoot = fs.mkdtempSync(path.join(testRoot, 'factory-'));
  const boardA = path.join(cliRoot, 'alpha', 'Tickets');
  const boardB = path.join(cliRoot, 'beta', 'Tickets');
  for (const board of [boardA, boardB]) {
    fs.mkdirSync(path.join(board, 'Backlog', 'Ready'), { recursive: true });
    fs.mkdirSync(path.join(board, 'Backlog', 'Needs further specification'), { recursive: true });
    fs.mkdirSync(path.join(board, 'Completed'), { recursive: true });
  }
  function ticket(board: string, dir: string, id: string, dep = '-', status = 'Backlog', criteria = true, filename = id) {
    fs.writeFileSync(path.join(board, dir, filename + '.md'), [
      '# ' + id + ' - Example ticket', '', '| Field | Value |', '|---|---|',
      '| **ID** | ' + id + ' |', '| **Status** | ' + status + ' |', '| **Depends on** | ' + dep + ' |',
      '', '## Acceptance Criteria', criteria ? '- [ ] Check the result' : 'Not specified', ''
    ].join('\n'), 'utf8');
  }
  ticket(boardA, 'Completed', 'GEN-001', '-', 'Completed');
  ticket(boardA, 'Backlog/Ready', 'GEN-002', 'GEN-001');
  ticket(boardB, 'Backlog/Ready', 'GEN-002', 'GEN-001');
  ticket(boardA, 'Backlog/Ready', 'GEN-003', '-', 'Blocked');
  ticket(boardA, 'Backlog/Ready', 'GEN-004', '-', 'Backlog', false);
  ticket(boardA, 'Backlog/Ready', 'GEN-005', '-', 'Backlog', true, 'duplicate-a');
  ticket(boardA, 'Backlog/Ready', 'GEN-005', '-', 'Backlog', true, 'duplicate-b');
  ticket(boardB, 'Backlog/Needs further specification', 'GEN-006');
  const planArgs = ['plan', '--board', 'alpha/Tickets', '--board', 'beta/Tickets', '--json'];
  const plan = await runCli(planArgs, cliRoot);
  assert(plan.exitCode === 0, 'Headless plan succeeds with no daemon');
  const data = JSON.parse(plan.output);
  assert(data.mode === 'plan-only' && data.dispatched === 0, 'No work or cost authorized by plan');
  assert(data.boards[0].ready.length === 1 && data.boards[0].ready[0].id === 'GEN-002', 'Only qualified ready ticket selected');
  assert(data.boards[0].blocked.length === 4, 'Blocked status, missing acceptance criteria and duplicate IDs rejected');
  assert(data.boards[1].ready.length === 0 && data.boards[1].blocked.length === 1, 'Completion on alpha does not unblock beta; draft not selected');
  assert((await runCli(['plan', '--board', '..'], cliRoot)).exitCode === 1, 'Reject escape outside selected workspace');
  assert((await runCli(['plan', '--board', 'alpha/Tickets', '--board', 'alpha/Tickets'], cliRoot)).exitCode === 1, 'Reject duplicate boards');
  assert(!fs.existsSync(path.join(cliRoot, '.agentic-kanban')), 'Planning performs no runtime writes');

  const { spawn } = await import('child_process');
  const cliPath = path.join(__dirname, 'cli.js');
  const child = spawn(process.execPath, [cliPath, 'start'], { cwd: cliRoot, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  const processClient = new DaemonClient(cliRoot);
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) throw new Error('CLI daemon exited early: ' + stderr + stdout);
      if (await processClient.isDaemonRunning()) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(ready, 'Actual CLI process starts an accessible daemon');
    const statusResult = await runCli(['status', '--json'], cliRoot);
    assert(JSON.parse(statusResult.output).running, 'Separate client can observe the daemon');
    const noAdapter = await processClient.run({ boardId: 'alpha', tickets: [ticketA], completedIds: [] });
    assert(noAdapter.dispatched === 0 && noAdapter.status === 'blocked', 'No adapter must never report a dispatched task');

    const { startFactoryDashboard } = await import('../src/orchestrator/dashboard/factoryDashboard');
    const snapshotFile = path.join(cliRoot, 'portfolio.json');
    fs.writeFileSync(snapshotFile, JSON.stringify({ schemaVersion: 1, asOf: '2026-01-01T00:00:00Z', boards: [{ board: 'Example snapshot', repository:'example/repo', revision: 'abc123', completedCount: 1, ready: [], blocked: [], columns: { Backlog: 1 } }] }));
    const dashboard = await startFactoryDashboard({ workspaceRoot: cliRoot, boardPaths: ['alpha/Tickets', 'beta/Tickets'], snapshotFile, port: 0 });
    try {
      const url = 'http://127.0.0.1:' + dashboard.port;
      const home = await fetch(url);
      assert(home.ok && (await home.text()).includes('Software Factory'), 'Dashboard serves real frontend');
      assert((await fetch(url + '/styles.css')).ok && (await fetch(url + '/app.js')).ok, 'Local frontend assets served');
      new Function(await (await fetch(url + '/app.js')).text()); // Syntax check; do not execute browser script in Node.
      const api = await fetch(url + '/api/overview');
      const snapshot = await api.json() as any;
      assert(api.ok && snapshot.mode === 'read-only' && snapshot.daemon.running && snapshot.boards.length === 3 && snapshot.boards[2].source === 'snapshot' && snapshot.boards[2].columns.Backlog === 1, 'Dashboard reports real daemon and board data');
      assert(snapshot.daemon.budget.totalCeiling === 0 && snapshot.daemon.profile.profile === 'plan-only', 'Workerless runtime has zero spend ceiling');
      assert(!JSON.stringify(snapshot).includes('authToken') && !JSON.stringify(snapshot).includes('leaseToken'), 'No control secrets in browser API');
      assert((await fetch(url + '/api/overview', { method: 'POST' })).status === 405, 'Dashboard does not dispatch or change state');
      assert((await fetch(url + '/api/overview', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status === 403, 'Cross-site browser API read refused');
    } finally { await dashboard.close(); }


    const crypto = await import('crypto');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa',{modulusLength:2048});
    const publicJwk: any = publicKey.export({format:'jwk'}); publicJwk.kid='test-key';publicJwk.alg='RS256';
    const controlFile=path.join(cliRoot,'control-test.json'), origin='https://factory.example.invalid', issuer='https://example.cloudflareaccess.com', audience='synthetic-audience', now=Math.floor(Date.now()/1000), ownerEmail='owner@example.invalid';
    fs.writeFileSync(controlFile,JSON.stringify({issuer,origin,audience,ownerEmail,minIssuedAt:now-5,inboxRoot:path.join(cliRoot,'drafts')}));
    const signed=(overrides:any={})=>{
      const b64=(value:any)=>Buffer.from(JSON.stringify(value)).toString('base64url');
      const body=b64({alg:'RS256',kid:'test-key'})+'.'+b64({iss:issuer,aud:[audience],email:ownerEmail,exp:now+60,iat:now,...overrides});
      return body+'.'+crypto.sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url');
    };
    const capacityFile=path.join(cliRoot,'capacity.json');
    fs.writeFileSync(capacityFile,JSON.stringify({schemaVersion:1,providers:[{name:'Example quota',status:'unavailable',source:'Test source',checkedAt:null,windows:[{name:'Weekly quota',unit:'percent',used:null,available:null,total:null,resetsAt:null}]},{name:'Example live',status:'live',source:'Test source',checkedAt:new Date().toISOString(),windows:[{name:'Weekly quota',unit:'percent',used:1,available:99,total:100,resetsAt:null}]}]}));
    const publishQueue=path.join(cliRoot,'publish-queue'),publishResults=path.join(cliRoot,'publish-results');fs.mkdirSync(publishQueue);fs.mkdirSync(publishResults);
    const {ticketDetailKey,writeTicketDetail}=await import('../src/orchestrator/dashboard/ticketDetails');
    const detailMarkdown='# EX-42 - Full markdown\n\n| Assignee | - |\n\n## Acceptance Criteria\n- [ ] Verified result';
    const detailKey=ticketDetailKey('example/repo','abc123','Tickets/Backlog/EX-42.md'),blobSha='c'.repeat(40);
    const snap=JSON.parse(fs.readFileSync(snapshotFile,'utf8'));snap.boards[0].ticketRoot='Tickets';snap.boards[0].mode='tickets';snap.boards[0].writeEnabled=true;snap.boards[0].tickets=[{id:'EX-42',title:'Full markdown',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Example',ticketPath:'Backlog/EX-42.md',assignee:null,detailKey,blobSha}];fs.writeFileSync(snapshotFile,JSON.stringify(snap));writeTicketDetail(snapshotFile,{key:detailKey,repository:'example/repo',revision:'abc123',ticketPath:'Tickets/Backlog/EX-42.md',blobSha,markdown:detailMarkdown});
    const controlDashboard=await startFactoryDashboard({workspaceRoot:cliRoot,boardPaths:['alpha/Tickets'],snapshotFile,capacityFile,controlFile,publishQueue,publishResults,port:0,keyFetcher:async()=>[publicJwk]});
    try{
      const base='http://127.0.0.1:'+controlDashboard.port;
      const data={requestId:crypto.randomUUID(),project:'Example snapshot',title:'Example ticket',description:'Only local draft',priority:'Normal',acceptance:['Verified result']};
      const headers={'Content-Type':'application/json','Origin':origin,'cf-access-jwt-assertion':signed()};
      const post=(body:any,h:any=headers)=>fetch(base+'/api/drafts',{method:'POST',headers:h,body:JSON.stringify(body)});
      assert((await post(data,{'Content-Type':'application/json','Origin':origin})).status===401,'Unauthenticated mutation refused');
      assert((await post(data,{...headers,'cf-access-jwt-assertion':signed({aud:['wrong']})})).status===401,'Wrong audience refused');
      assert((await post(data,{...headers,'cf-access-jwt-assertion':signed({iat:now-100})})).status===401,'Pre-MFA-issued token refused');
      assert((await post(data,{...headers,Origin:'https://unrelated.example.invalid'})).status===403,'Cross-origin mutation refused');
      const created=await post(data);assert(created.status===201,'Verified owner can create only local draft');
      const draft=await created.json() as any;assert(draft.state==='draft'&&draft.markdown.includes('Verified result'),'Draft carries Markdown criteria');
      assert((await post(data)).status===201,'Idempotent duplicate accepted without duplicate draft');
      assert((await post({...data,title:'Conflicting request'})).status===400,'Idempotency collision rejected');
      const quota={provider:'Example quota',window:'Weekly quota',used:20,available:80,resetsAt:new Date(Date.now()+3600000).toISOString()};
      const quotaPost=(body:any,h:any=headers)=>fetch(base+'/api/capacity/manual',{method:'POST',headers:h,body:JSON.stringify(body)});
      assert((await quotaPost(quota,{'content-type':'application/json','origin':origin})).status===401,'Manual capacity requires owner JWT');
      assert((await quotaPost({...quota,available:90})).status===400,'Refuse invalid percentages');
      assert((await quotaPost({...quota,provider:'Example live'})).status===400,'Refuse overriding live provider quotas');
      assert((await quotaPost(quota)).status===201,'Owner can save manual capacity');
      const updatedCapacity=(await (await fetch(base+'/api/overview')).json() as any).capacity;
      assert(updatedCapacity[0].status==='manual'&&updatedCapacity[0].windows[0].available===80&&updatedCapacity[1].status==='live','Merged manual quota remains clearly labelled');
      const detailUrl=base+'/api/tickets/'+detailKey;
      assert((await fetch(detailUrl)).status===401,'Full Markdown is owner-only');
      const details=await (await fetch(detailUrl,{headers})).json() as any;assert(details.detail.markdown===detailMarkdown,'Full ticket body returned from exact snapshot');
      const actionPost=(kind:string,value:string,requestId=crypto.randomUUID(),h:any=headers)=>fetch(detailUrl+'/'+kind,{method:'POST',headers:h,body:JSON.stringify({requestId,value})});
      assert((await actionPost('comment','test comment',crypto.randomUUID(),{'Content-Type':'application/json',Origin:origin})).status===401,'Unauthenticated comment rejected');
      assert((await actionPost('assign','unregistered-agent')).status===400,'Unknown agent rejected');
      const auto=await actionPost('assign','auto');assert(auto.status===202,'Auto orchestration request persisted');const autoRecord=await auto.json() as any;
      assert(!fs.existsSync(path.join(publishQueue,'publish-'+autoRecord.id+'.json')),'Auto does not pretend to publish or dispatch');
      const commentResponse=await actionPost('comment','Owner correction');assert(commentResponse.status===202,'Comment publication request accepted');const commentRecord=await commentResponse.json() as any;
      const manual=await actionPost('assign','devin-cli');assert(manual.status===202,'Manual assignment request accepted');
      const actionDetails=await (await fetch(detailUrl,{headers})).json() as any;assert(actionDetails.actions.length===3&&actionDetails.actions.some((a:any)=>a.state==='awaiting-orchestration'),'Ticket interaction history visible');
      const { publishTicket, GitHubError, TicketPublishQueue }=await import('../src/orchestrator/dashboard/ticketPublisher');
      const q=new TicketPublishQueue(publishQueue,publishResults);
      // Record only the explicit approved draft and the registered synthetic repository.
      const publishUrl=base+'/api/drafts/'+draft.id+'/publish';
      assert((await fetch(publishUrl,{method:'POST',headers:{'Content-Type':'application/json','Origin':origin},body:'{}'})).status===401,'Unauthenticated publication refused');
      // A project becoming read-only must refuse all new API writes, including an already-created draft.
      const disabled=JSON.parse(fs.readFileSync(snapshotFile,'utf8'));disabled.boards[0].writeEnabled=false;
      disabled.boards.push({board:'Repository only',repository:'example/readonly',mode:'repository',writeEnabled:true,ready:[],blocked:[],columns:{},completedCount:0,tickets:[]});
      fs.writeFileSync(snapshotFile,JSON.stringify(disabled));
      const disabledDetail=await (await fetch(detailUrl,{headers})).json() as any;
      assert(!disabledDetail.writeEnabled&&!disabledDetail.publishEnabled&&disabledDetail.assignableAgents.length===0,'Read-only detail remains visible without write controls');
      assert((await actionPost('comment','Refused')).status===403,'Read-only board refuses comments');
      assert((await actionPost('assign','devin-cli')).status===403,'Read-only board refuses assignments');
      assert((await actionPost('assign','auto')).status===403,'Read-only board refuses Auto requests');
      assert((await post({...data,requestId:crypto.randomUUID()})).status===400,'Read-only board refuses draft creation');
      assert((await post({...data,project:'Repository only',requestId:crypto.randomUUID()})).status===400,'Repository-only board refuses draft creation even if opted in');
      assert((await fetch(publishUrl,{method:'POST',headers,body:'{}'})).status===403,'Read-only board refuses previously-created draft publication');
      fs.writeFileSync(snapshotFile,JSON.stringify(snap));
      const queued=await fetch(publishUrl,{method:'POST',headers,body:'{}'});assert(queued.status===202,'Owner explicitly queues approved project publication');
      const job=await queued.json() as any;assert(q.status(draft.id)?.state==='queued','Private request queued');
      const project={name:draft.project,repository:'example/repo',credentialFile:'unused',writeEnabled:true};
      const calls:any[]=[];let prior:any[]=[];let gotFile=false,gotBranch=false;const sha='a'.repeat(40);
      const fakeRequest=async (_r:string,_t:string,m:string,u:string,b?:any):Promise<any>=>{
        calls.push({m,u,b});if(u==='')return {default_branch:'main',private:true};
        if(u.startsWith('/pulls?'))return prior;
        if(u==='/git/ref/heads/main')return {object:{sha}};
        if(u.startsWith('/git/ref/heads/factory')){if(!gotBranch)throw new GitHubError(404);return {object:{sha}}}
        if(u==='/git/refs'){gotBranch=true;return {}}
        if(u.startsWith('/contents/')&&m==='GET'){if(!gotFile)throw new GitHubError(404);return {encoding:'base64',content:calls.find(c=>c.m==='PUT').b.content}}
        if(u.startsWith('/contents/')&&m==='PUT'){gotFile=true;return {}}
        if(u==='/pulls'&&m==='POST'){prior=[{head:{ref:'factory/ticket-'+job.id},base:{ref:'main'},html_url:'https://github.com/example/repo/pull/42'}];return prior[0]}
        throw new Error('Unanticipated request '+u);
      };
      assert(await publishTicket(job,project,fakeRequest,'test-only')==='https://github.com/example/repo/pull/42','Publication creates a verified PR');
      assert(calls.filter(c=>c.m==='PUT').length===1&&calls.find(c=>c.m==='PUT').b.branch==='factory/ticket-'+job.id&&calls.find(c=>c.m==='PUT').u.includes('/Tickets/Backlog/FAC-'),'Only new isolated backlog file written');
      assert(await publishTicket(job,project,fakeRequest,'test-only')==='https://github.com/example/repo/pull/42'&&calls.filter(c=>c.m==='PUT').length===1,'Idempotent publication does not duplicate PR or file');
      const mutation=JSON.parse(fs.readFileSync(path.join(publishQueue,'publish-'+commentRecord.id+'.json'),'utf8'));
      let mutationPut:any;const mutationRequest=async (_r:string,_t:string,m:string,u:string,b?:any):Promise<any>=>{
        if(u==='')return {default_branch:'main',private:true};if(u.startsWith('/pulls?'))return [];if(u==='/git/ref/heads/main')return {object:{sha}};
        if(u.startsWith('/git/ref/heads/factory'))throw new GitHubError(404);if(u==='/git/refs')return {};
        if(u.startsWith('/contents/')&&m==='GET')return {sha:blobSha,encoding:'base64',content:Buffer.from(detailMarkdown).toString('base64')};
        if(u.startsWith('/contents/')&&m==='PUT'){mutationPut=b;return {}}
        if(u==='/pulls'&&m==='POST')return {html_url:'https://github.com/example/repo/pull/43'};throw new Error('Unexpected mutation request');};
      assert(await publishTicket(mutation,project,mutationRequest,'test-only')==='https://github.com/example/repo/pull/43','Comment creates separate one-file PR');
      assert(mutationPut.sha===blobSha&&mutationPut.branch!=='main'&&Buffer.from(mutationPut.content,'base64').toString('utf8').includes('Owner correction'),'Comment bound to original blob in isolated branch');
      let staleRefused=false;try{await publishTicket({...mutation,mutation:{...mutation.mutation,blobSha:'d'.repeat(40)}},project,mutationRequest,'test-only')}catch{staleRefused=true}assert(staleRefused,'Concurrent ticket edit refuses stale publication');
      const list=await fetch(base+'/api/drafts',{headers:{'cf-access-jwt-assertion':signed()}});
      assert((await list.json() as any).drafts.length===1,'Only one draft persisted');
      assert((await fetch(base+'/api/drafts/'+draft.id+'/archive',{method:'POST',headers,body:'{}'})).status===409,'Archive refused after explicit publication queue');
    }finally{await controlDashboard.close()}

    const machineFile=path.join(cliRoot,'machine-test.json'),machineAud='synthetic-machine-audience',clientId='synthetic.access';
    fs.writeFileSync(machineFile,JSON.stringify({issuer,origin:'https://machine.example.invalid',audience:machineAud,serviceClientId:clientId,minIssuedAt:now-5,inboxRoot:path.join(cliRoot,'drafts')}));
    const machineDashboard=await startFactoryDashboard({workspaceRoot:cliRoot,boardPaths:[],snapshotFile,publishQueue,publishResults,machineControlFile:machineFile,port:0,keyFetcher:async()=>[publicJwk]});
    try{const machineBase='http://127.0.0.1:'+machineDashboard.port;const machineAssertion=signed({aud:machineAud,email:undefined,common_name:clientId,sub:'',type:'app'});const mh={'cf-access-jwt-assertion':machineAssertion};
      assert((await fetch(machineBase+'/api/overview')).status===401,'Machine overview requires service assertion');
      assert((await fetch(machineBase+'/api/overview',{headers:{'cf-access-jwt-assertion':signed()}})).status===401,'Human JWT not accepted for machine API');
      assert((await fetch(machineBase+'/api/overview',{headers:{'cf-access-jwt-assertion':signed({aud:[machineAud],email:undefined,common_name:'other.access',sub:'',type:'app'})}})).status===401,'Wrong service client ID refused');
      assert((await fetch(machineBase+'/api/overview',{headers:mh})).ok,'Exact machine service JWT can read overview');
      assert((await fetch(machineBase+'/api/actions',{headers:mh})).ok,'Machine sees action queue');
      assert((await fetch(machineBase+'/',{headers:mh})).status===404,'Machine app cannot serve human dashboard');
      const assignment={requestId:crypto.randomUUID(),value:'auto'};
      assert((await fetch(machineBase+'/api/tickets/'+detailKey+'/assign',{method:'POST',headers:{...mh,'Content-Type':'application/json','Origin':'https://machine.example.invalid'},body:JSON.stringify(assignment)})).status===403,'Browser origins refused by machine service');
      assert((await fetch(machineBase+'/api/tickets/'+detailKey+'/assign',{method:'POST',headers:{...mh,'Content-Type':'application/json'},body:JSON.stringify(assignment)})).status===202,'Service may queue scoped action without browser origin');
      const routeUrl=machineBase+'/api/actions/'+assignment.requestId+'/route';const route={state:'selected',agent:'devin-cli',reason:'Free technical runner; separate review required'};
      assert((await fetch(routeUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(route)})).status===401,'Unauthenticated Auto route refused');
      const disabled=JSON.parse(fs.readFileSync(snapshotFile,'utf8'));disabled.boards[0].writeEnabled=false;fs.writeFileSync(snapshotFile,JSON.stringify(disabled));
      assert((await fetch(routeUrl,{method:'POST',headers:{...mh,'Content-Type':'application/json'},body:JSON.stringify(route)})).status===403,'Machine cannot route queued Auto once project is read-only');
      fs.writeFileSync(snapshotFile,JSON.stringify(snap));
      assert((await fetch(routeUrl,{method:'POST',headers:{...mh,'Content-Type':'application/json'},body:JSON.stringify(route)})).status===202,'Machine resolves existing Auto request');
      const routeActions=await (await fetch(machineBase+'/api/actions',{headers:mh})).json() as any;
      const routed=routeActions.actions.find((a:any)=>a.id===assignment.requestId);assert(routed.route.agent==='devin-cli'&&routed.publication.state==='queued','Selected agent and scoped publication visible');
      assert((await fetch(routeUrl,{method:'POST',headers:{...mh,'Content-Type':'application/json'},body:JSON.stringify({...route,agent:'codex'})})).status===400,'Existing route cannot be silently changed');
    }finally{await machineDashboard.close()}
    const {evaluateMergeGate,mergeVerifiedPullRequest}=await import('../src/orchestrator/review/mergeGate');
    const head='a'.repeat(40),baseSha='b'.repeat(40),repo='test/merge';
    const candidate:any={repository:repo,number:4,headSha:head,baseSha,headRef:'factory/branch',baseRef:'main',open:true,draft:false,mergeable:true,mergeableState:'clean',reviewDecision:'unknown',checks:[{name:'tests',headSha:head,state:'success'}],checksComplete:true,changedFiles:['src/main.ts'],filesComplete:true};
    const policy={repository:repo,enabled:true,allowedBase:'main',requiredCheckNames:['tests']};
    const evidence:any={implementationSessionId:'impl',validationKind:'technical',review:{sessionId:'review',headSha:head,baseSha,approved:true,criteria:[{criterion:'Tests and regression',passed:true}],blockingFindings:[],validationKind:'technical'},tests:{sessionId:'review',headSha:head,baseSha,commands:[{command:'npm test',exitCode:0}]}};
    const receipts:any={impl:{sessionId:'impl',role:'implementation',repository:repo,headSha:head,baseSha,state:'succeeded',startedAt:1,finishedAt:2},review:{sessionId:'review',role:'review',repository:repo,headSha:head,baseSha,state:'succeeded',startedAt:3,finishedAt:4}};
    const lookup=(id:string)=>receipts[id];
    assert(evaluateMergeGate(candidate,evidence,policy,lookup).allowed,'Independent verified technical work eligible');
    assert(!evaluateMergeGate(candidate,{...evidence,review:{...evidence.review,sessionId:'impl'}},policy,lookup).allowed,'Self-review cannot authorize merge');
    assert(!evaluateMergeGate(candidate,{...evidence,review:{...evidence.review,sessionId:'fake'}},policy,lookup).allowed,'Unregistered reviewer cannot authorize merge');
    assert(!evaluateMergeGate({...candidate,headSha:'c'.repeat(40)},evidence,policy,lookup).allowed,'New SHA invalidates reviews and tests');
    assert(!evaluateMergeGate({...candidate,checks:[]},evidence,policy,lookup).allowed,'Missing CI fails closed');
    assert(!evaluateMergeGate({...candidate,changedFiles:['assets/model.glb']},evidence,policy,lookup).allowed,'Visual change requires owner decision');
    assert(evaluateMergeGate({...candidate,changedFiles:['assets/model.glb']},{...evidence,humanApprovedHeadSha:head},policy,lookup).allowed,'Owner visual approval bound to same SHA');
    assert(!evaluateMergeGate(candidate,{...evidence,review:{...evidence.review,blockingFindings:['regression']}},policy,lookup).allowed,'Blocking findings prevent merge');
    let merges=0,reads=0;const mergeExact=async (_repo:string,_n:number,sha:string)=>{assert(sha===head,'Exact SHA passed to merge API');merges++;return {merged:true,sha}};
    assert((await mergeVerifiedPullRequest({policy,evidence,lookup,readFresh:async()=>candidate,mergeExact})).merged&&merges===1,'Verified merge uses exact head SHA');
    assert(!(await mergeVerifiedPullRequest({policy,evidence,lookup,readFresh:async()=>++reads===1?candidate:{...candidate,baseSha:'d'.repeat(40)},mergeExact})).merged&&merges===1,'Base race refuses merge');
    const {mergeGitHubVerified}=await import('../src/orchestrator/review/githubMergeAdapter');let ghMerges=0;
    const mockGitHubMerge=async (_repo:string,method:'GET'|'PUT',suffix:string,body?:any)=>{
      if(suffix==='/pulls/4')return {number:4,base:{ref:'main',repo:{full_name:repo}},head:{ref:'factory/branch',sha:head,repo:{full_name:repo}},state:'open',merged:false,draft:false,mergeable:true,mergeable_state:'clean',changed_files:1};
      if(suffix==='/branches/main')return {commit:{sha:baseSha}};
      if(suffix.startsWith('/pulls/4/files'))return [{filename:'src/main.ts',status:'modified'}];
      if(suffix.includes('/check-runs'))return {total_count:1,check_runs:[{id:1,name:'tests',head_sha:head,status:'completed',conclusion:'success'}]};
      if(suffix.includes('/status?'))return {sha:head,total_count:0,statuses:[]};
      if(suffix.startsWith('/pulls/4/reviews'))return [];
      if(suffix==='/pulls/4/merge'&&method==='PUT'){assert(body.sha===head&&body.merge_method==='squash','GitHub conditional merge includes verified SHA');ghMerges++;return {merged:true,sha:head};}
      throw new Error('Unexpected mocked GitHub request '+suffix);
    };
    assert((await mergeGitHubVerified({repository:repo,number:4,policy,evidence,lookup,request:mockGitHubMerge})).merged&&ghMerges===1,'Real REST contract merges only after fresh verified gate');
    assert(!(await mergeGitHubVerified({repository:repo,number:4,policy,evidence:{...evidence,review:{...evidence.review,approved:false}},lookup,request:mockGitHubMerge})).merged&&ghMerges===1,'GitHub merge call never made for rejected review');
    const {reviewTicketPublication}=await import('../src/orchestrator/review/ticketReviewWorker');const {expectedTicketChange,GitHubError:ReviewGitHubError}=await import('../src/orchestrator/dashboard/ticketPublisher');
    const ticketJob={id:crypto.randomUUID(),project:'Metadata only',repository:repo,title:'Explicit ticket test',markdown:'# Explicit ticket test\n\n## Acceptance Criteria\n- [ ] Verified result\n',requestedAt:new Date(Date.now()-10000).toISOString()};
    const ticketProject={name:ticketJob.project,repository:repo,credentialFile:'unused',writeEnabled:true};const ticketPublication={id:ticketJob.id,state:'published' as const,url:'https://github.com/'+repo+'/pull/8',completedAt:new Date(Date.now()-1000).toISOString()};
    const change=await expectedTicketChange(ticketJob,ticketProject,baseSha,async()=>{throw new Error('No base content needed')});
    let ticketMerges=0,reviewCalls=0,extraFile=false,alteredContent=false,reviewApproved=true,publicRepository=false,secretContent=false;
    const ticketRequest=async (_repo:string,method:'GET'|'PUT',suffix:string,body?:any)=>{
      if(suffix==='')return {private:!publicRepository,default_branch:'main',allow_squash_merge:true};
      if(suffix==='/pulls/8')return {number:8,base:{ref:'main',repo:{full_name:repo}},head:{ref:'factory/ticket-'+ticketJob.id,sha:head,repo:{full_name:repo}},state:'open',merged:false,draft:false,mergeable:true,mergeable_state:'clean',changed_files:extraFile?2:1};
      if(suffix==='/branches/main')return {commit:{sha:baseSha}};
      if(suffix.startsWith('/pulls/8/files'))return extraFile?[{filename:change.ticketPath},{filename:'src/unexpected.ts'}]:[{filename:change.ticketPath}];
      if(suffix.includes('/check-runs'))return {total_count:0,check_runs:[]};if(suffix.includes('/status?'))return {sha:head,total_count:0,statuses:[]};if(suffix.startsWith('/pulls/8/reviews'))return [];
      if(suffix.startsWith('/contents/')&&suffix.endsWith(baseSha))throw new ReviewGitHubError(404);
      if(suffix.startsWith('/contents/')&&suffix.endsWith(head)){const contents=alteredContent?change.markdown+'unexpected':change.markdown;return {encoding:'base64',sha:crypto.createHash('sha1').update('blob '+Buffer.byteLength(contents)+'\0').update(contents).digest('hex'),content:Buffer.from(contents).toString('base64')}}
      if(suffix==='/pulls/8/merge'&&method==='PUT'){assert(body.sha===head,'Ticket merge bound to verified head');ticketMerges++;return {merged:true,sha:head}}
      throw new Error('Unexpected mocked metadata request '+suffix);
    };
    const fakeReviewer=async(_prompt:string)=>{reviewCalls++;return {sessionId:'verified-review-'+reviewCalls,startedAt:Date.now()+1,finishedAt:Date.now()+2,approved:reviewApproved,criteria:[{criterion:'Only intended ticket change',passed:reviewApproved}],blockingFindings:reviewApproved?[]:['Defect']}};
    const reviewParams={job:ticketJob,publication:ticketPublication,project:ticketProject,request:ticketRequest,reviewer:fakeReviewer};
    assert((await reviewTicketPublication(reviewParams)).state==='merged'&&ticketMerges===1&&reviewCalls===1,'Explicit private metadata PR passes actual review lane contract');
    reviewApproved=false;assert((await reviewTicketPublication(reviewParams)).state==='blocked'&&ticketMerges===1,'Reviewer rejection prevents metadata merge');
    extraFile=true;assert((await reviewTicketPublication(reviewParams)).state==='blocked'&&reviewCalls===2&&ticketMerges===1,'Unexpected code file is blocked before model call');extraFile=false;
    alteredContent=true;assert((await reviewTicketPublication(reviewParams)).state==='blocked'&&reviewCalls===2,'Exact content mismatch blocked before model call');alteredContent=false;
    publicRepository=true;assert((await reviewTicketPublication(reviewParams)).state==='blocked'&&reviewCalls===2,'Public metadata auto-merge refused');
    const secretJob={...ticketJob,markdown:ticketJob.markdown+'\n-----BEGIN '+'PRIVATE KEY-----\n'};const secretChange=await expectedTicketChange(secretJob,ticketProject,baseSha,async()=>{throw new Error('No read')});
    publicRepository=false;const secretRequest=async(r:string,m:'GET'|'PUT',u:string,b?:any)=>{if(u.startsWith('/contents/')&&u.endsWith(head))return {encoding:'base64',sha:crypto.createHash('sha1').update('blob '+Buffer.byteLength(secretChange.markdown)+'\0').update(secretChange.markdown).digest('hex'),content:Buffer.from(secretChange.markdown).toString('base64')};return ticketRequest(r,m,u,b)};
    assert((await reviewTicketPublication({...reviewParams,job:secretJob,request:secretRequest})).state==='blocked'&&reviewCalls===2,'Suspected credential never sent to independent model');
    await processClient.pause();
    assert((await processClient.getStatus()).scheduler.paused, 'Pause works across process boundary');
    await processClient.resume();
    assert(!(await processClient.getStatus()).scheduler.paused, 'Resume works across process boundary');
    const duplicate = spawn(process.execPath, [cliPath, 'start'], { cwd: cliRoot, windowsHide: true });
    const duplicateExit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { duplicate.kill(); reject(new Error('Duplicate daemon did not exit')); }, 5000);
      duplicate.once('exit', code => { clearTimeout(timer); resolve(code); });
      duplicate.once('error', error => { clearTimeout(timer); reject(error); });
    });
    assert(duplicateExit === 1 && await processClient.isDaemonRunning(), 'Second process cannot steal runtime lock');
    await processClient.stop();
    const exitCode = await Promise.race([exited, new Promise<number>(resolve => setTimeout(() => resolve(-1), 5000))]);
    assert(exitCode === 0, 'CLI daemon gracefully exits after stop');
    assert(!fs.existsSync(processClient.getDaemonInfoPath()), 'Daemon control file removed');
  } finally {
    if (child.exitCode === null) child.kill();
  }

  // Two simultaneous CLI starts must produce exactly one surviving owner.
  const raceRoot = fs.mkdtempSync(path.join(testRoot, 'factory-race-'));
  const racers = [spawn(process.execPath, [cliPath, 'start'], { cwd: raceRoot, windowsHide: true }),
    spawn(process.execPath, [cliPath, 'start'], { cwd: raceRoot, windowsHide: true })];
  const raceClient = new DaemonClient(raceRoot);
  try {
    let raceReady = false;
    for (let i = 0; i < 80; i++) {
      if (racers.filter(p => p.exitCode === 1).length === 1 && await raceClient.isDaemonRunning()) { raceReady = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(raceReady && racers.filter(p => p.exitCode === null).length === 1, 'Simultaneous starts cannot both own a workspace');
    const owner = racers.find(p => p.exitCode === null)!;
    const ownerExit = new Promise(resolve => owner.once('exit', resolve));
    owner.kill('SIGKILL');
    await ownerExit;
    // The abrupt stop leaves stale runtime state; real new CLI must recover it.
    const replacement = spawn(process.execPath, [cliPath, 'start'], { cwd: raceRoot, windowsHide: true });
    try {
      let recovered = false;
      for (let i = 0; i < 80; i++) {
        if (replacement.exitCode !== null) throw new Error('Replacement daemon failed to recover');
        if (await raceClient.isDaemonRunning()) { recovered = true; break; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert(recovered, 'CLI recovers valid stale workspace lock after abrupt process exit');
      await raceClient.stop();
    } finally { if (replacement.exitCode === null) replacement.kill(); }
  } finally { for (const runner of racers) if (runner.exitCode === null) runner.kill(); }


  // Read-only repository sync uses injected responses; no external request or real token.
  const { syncPortfolio } = await import('../src/orchestrator/dashboard/portfolioSync');
  const syncRoot = fs.mkdtempSync(path.join(testRoot, 'factory-sync-'));
  const credentialFile = path.join(syncRoot, 'test-credential');
  const syncOutput = path.join(syncRoot, 'snapshot.json');
  fs.writeFileSync(credentialFile, 'synthetic-only', { encoding: 'utf8', mode: 0o600 });
  const calls: string[] = [];
  let prFail = false, prTitle = 'Initial PR', revision='verified-revision', notReadyPath='Assistance Required/NOT-READY.md', corruptRemote=false;
  const {createHash}=await import('crypto');
  const blobHash=(md:string)=>createHash('sha1').update('blob '+Buffer.byteLength(md)+'\0').update(md).digest('hex');
  let candidate='# DEMO-2 - Example ready\n\n| Field | Value |\n|---|---|\n| **ID** | DEMO-2 |\n| **Status** | Backlog |\n| **Depends on** | DEMO-1 |\n\n## Acceptance Criteria\n- [ ] Verify\n';
  const complete='# DEMO-1 - Complete\n\n| Field | Value |\n|---|---|\n| **ID** | DEMO-1 |\n| **Status** | Completed |\n';
  const notReady='# DEMO-3 - Waiting on approval\n\n## Summary\nNeeds owner decision';
  const blobCalls=()=>calls.filter(c=>c.startsWith('/git/blobs/'));
  const mockRequest = async (_repo: string, suffix: string, _token: string) => {
    calls.push(suffix);
    if (!suffix) return { default_branch: 'main', private: _repo !== 'example/repo-only', pushed_at: '2026-01-01T10:00:00Z' };
    if (suffix === '/pulls?state=open&per_page=100&sort=updated&direction=desc') {
      if (prFail) throw new Error('Synthetic PR endpoint unavailable');
      return Array.from({length: _repo === 'example/repo-only' ? 100 : 1}, (_,i)=>({number:i+1,title:prTitle,draft:false,state:'open',updated_at:'2026-01-01T11:00:00Z',html_url:'https://invalid.example/',user:{login:'example-author'},body:'private body excluded',diff:'private diff excluded'}));
    }
    if (_repo === 'example/repo-only') throw new Error('Repository-only sync must never read a commit or tree');
    if (suffix === '/commits/main') return { sha: revision, commit: { tree: { sha: 'root-tree' } } };
    if (suffix === '/git/trees/root-tree') return { tree: [{ path: 'Tickets', type: 'tree', sha: 'board-tree' }] };
    if (suffix === '/git/trees/board-tree?recursive=1') return { tree: [
      { path: 'Backlog/Ready/DEMO-2.md', type: 'blob', mode: '100644', sha: blobHash(candidate) },
      { path: 'Completed/DEMO-1.md', type: 'blob', mode: '100644', sha: blobHash(complete) },
      { path: notReadyPath, type: 'blob', mode: '100644', sha: blobHash(notReady) },
      { path: 'Backlog/Ready/ESCAPE.md', type: 'blob', mode: '120000', sha: 'symlink' }
    ] };
    const blob=[candidate,complete,notReady].find(md=>suffix==='/git/blobs/'+blobHash(md));
    if (blob === undefined) throw new Error('Unexpected non-board blob');
    return {encoding:'base64',content:Buffer.from(corruptRemote&&blob===candidate?'not the registered object':blob).toString('base64')};
  };
  const syncConfig = { schemaVersion: 1 as const, projects: [{ name: 'Example project', repository: 'example/project', credentialFile }, { name:'Repository only', repository:'example/repo-only', credentialFile, boardMode:'repository' as const,writeEnabled:true }] };
  assert(await syncPortfolio(syncConfig, syncOutput, mockRequest) === 2, 'Read-only sync publishes approved registered projects');
  const saved = fs.readFileSync(syncOutput, 'utf8');
  const synced = JSON.parse(saved);
  assert(synced.boards[0].ready.length === 1 && synced.boards[0].columns['Assistance Required'] === 1, 'Verified commit and ticket counts from remote tree');
  assert(synced.boards[0].tickets.length === 3 && calls.some(c => c.endsWith(blobHash(notReady))) && !calls.some(c => c.endsWith('symlink')), 'Full ticket metadata includes blocked work and excludes symlinks');
  assert(!saved.includes('synthetic-only'), 'Credential excluded from snapshot');
  const {readPortfolioSnapshot}=await import('../src/orchestrator/dashboard/portfolioSnapshot');
  const readBoards=readPortfolioSnapshot(syncOutput);
  assert(readBoards[0].mode==='tickets'&&!readBoards[0].writeEnabled&&readBoards[0].repoStatus?.openPrs[0].url==='https://github.com/example/project/pull/1','Ticket board safely defaults read-only and PR URL is scoped');
  assert(readBoards[1].mode==='repository'&&!readBoards[1].writeEnabled&&readBoards[1].tickets?.length===0&&readBoards[1].repoStatus?.openPrs.length===100&&readBoards[1].repoStatus?.truncated,'Repository-only metadata is bounded and not writable');
  assert(!saved.includes('private body excluded')&&!saved.includes('private diff excluded')&&!saved.includes('invalid.example'),'PR bodies, diffs and arbitrary URLs excluded');
  const before = calls.length;
  prTitle='Updated PR';
  await syncPortfolio(syncConfig, syncOutput, mockRequest);
  assert(calls.length === before + 5, 'Unchanged ticket revision refreshes PR metadata without redundant blob or tree requests');
  assert(readPortfolioSnapshot(syncOutput)[0].repoStatus?.openPrs[0].title===prTitle,'Updated open PR metadata fetched even when ticket revision unchanged');
  prFail=true;
  await syncPortfolio(syncConfig, syncOutput, mockRequest);
  const partial=readPortfolioSnapshot(syncOutput);
  assert(partial[0].tickets?.length===3&&!partial[0].repoStatus?.openPrsAvailable&&partial[0].repoStatus?.openPrs.length===0,'Partial PR API failure preserves tickets and marks PR data unavailable');
  // Cross-revision reuse must follow the exact path and SHA from the new Git tree.
  const firstDetails=readBoards[0].tickets!;
  const detailPath=(key:string)=>path.join(syncRoot,'ticket-details',key+'.json');
  const {readTicketDetail}=await import('../src/orchestrator/dashboard/ticketDetails');
  let beforeBlobs=blobCalls().length;
  revision='new-revision';candidate=candidate.replace('Example ready','Updated ready');prFail=false;
  await syncPortfolio(syncConfig,syncOutput,mockRequest);
  assert(blobCalls().length===beforeBlobs+1&&blobCalls().at(-1)?.endsWith(blobHash(candidate)),'Changed revision fetches only the changed blob');
  let current=readPortfolioSnapshot(syncOutput)[0];
  const reused=current.tickets!.find(t=>t.blobSha===blobHash(complete))!;
  assert(reused.detailKey!==firstDetails.find(t=>t.blobSha===blobHash(complete))!.detailKey&&readTicketDetail(syncOutput,reused.detailKey!).detail.markdown===complete,'Unchanged immutable content rekeyed for the new revision');
  assert(firstDetails.every(t=>!fs.existsSync(detailPath(t.detailKey!))),'Old revision detail keys pruned only after successful snapshot');
  // Tampering with the previous Markdown or removing a cache file must force API fallback.
  const bad=current.tickets!.find(t=>t.blobSha===blobHash(complete))!;
  const absent=current.tickets!.find(t=>t.blobSha===blobHash(notReady))!;
  const badDetail=JSON.parse(fs.readFileSync(detailPath(bad.detailKey!),'utf8'));
  fs.writeFileSync(detailPath(bad.detailKey!),JSON.stringify({...badDetail,markdown:'Tampered content'}));
  fs.unlinkSync(detailPath(absent.detailKey!));
  beforeBlobs=blobCalls().length;revision='third-revision';
  await syncPortfolio(syncConfig,syncOutput,mockRequest);
  assert(blobCalls().length===beforeBlobs+2&&blobCalls().slice(beforeBlobs).includes('/git/blobs/'+blobHash(complete))&&blobCalls().slice(beforeBlobs).includes('/git/blobs/'+blobHash(notReady)),'Tampered and missing previous caches both fetch exact blobs');
  current=readPortfolioSnapshot(syncOutput)[0];
  assert(readTicketDetail(syncOutput,current.tickets!.find(t=>t.blobSha===blobHash(complete))!.detailKey!).detail.markdown===complete,'Cache fallback returns verified real content');
  // On unchanged revisions, malformed cache identity triggers a tree recheck and repair.
  const wrongIdentity=current.tickets!.find(t=>t.blobSha===blobHash(complete))!;
  const wrong=JSON.parse(fs.readFileSync(detailPath(wrongIdentity.detailKey!),'utf8'));
  fs.writeFileSync(detailPath(wrongIdentity.detailKey!),JSON.stringify({...wrong,repository:'other/repo'}));
  beforeBlobs=blobCalls().length;
  await syncPortfolio(syncConfig,syncOutput,mockRequest);
  assert(blobCalls().length===beforeBlobs+1&&readTicketDetail(syncOutput,wrongIdentity.detailKey!).detail.repository==='example/project','Same-revision corrupt identity repaired with exact API blob');
  // An identical SHA at a new path is not a cache hit: path is part of the authority boundary.
  beforeBlobs=blobCalls().length;revision='fourth-revision';notReadyPath='Backlog/RENAMED.md';
  await syncPortfolio(syncConfig,syncOutput,mockRequest);
  assert(blobCalls().length===beforeBlobs+1&&blobCalls().at(-1)?.endsWith(blobHash(notReady)),'Renamed path never reuses prior-path cache even with identical bytes');
  current=readPortfolioSnapshot(syncOutput)[0];
  const preserved=fs.readFileSync(syncOutput,'utf8');
  const preservedKeys=current.tickets!.map(t=>t.detailKey!);
  revision='fifth-revision';candidate=candidate.replace('Updated ready','New content');corruptRemote=true;
  let mismatchFailed=false;try{await syncPortfolio(syncConfig,syncOutput,mockRequest)}catch{mismatchFailed=true}
  assert(mismatchFailed&&fs.readFileSync(syncOutput,'utf8')===preserved&&preservedKeys.every(key=>fs.existsSync(detailPath(key))),'A mismatched API blob aborts refresh and retains prior snapshot and all detail keys');
  corruptRemote=false;
  const previous = fs.readFileSync(syncOutput, 'utf8');
  let failed = false;
  try { await syncPortfolio(syncConfig, syncOutput, async () => { throw new Error('synthetic auth failure'); }); } catch { failed = true; }
  assert(failed && fs.readFileSync(syncOutput, 'utf8') === previous, 'Failed sync preserves previous snapshot');

  console.log('Factory CLI lifecycle, read-only scoped board planning, and fail-closed dispatch verified.');

  console.log('\n=== All Milestone M4 Tests Passed Successfully ===');
}

runM4Tests().catch(err => {
  console.error('Milestone M4 Test Failed:', err);
  process.exit(1);
});
