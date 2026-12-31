import * as assert from 'node:assert/strict';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ExecutorConfig, validateExecutorConfig } from './config';
import { TicketJob, TicketJobStore } from './jobStore';
import { SessionEventReader, sessionArgs, finalJson, processStart } from './providerSession';
import { writeStartRequest } from './startRequests';
import { TicketExecutor } from './ticketExecutor';
import { GitHubError } from '../dashboard/ticketPublisher';
import { readTicketExecutions } from '../dashboard/ticketExecutions';

/**
 * Exercises the executor against a real local Git remote and scripted CLIs that
 * emit the providers' event formats. This proves the coordination, not a provider login.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs=require('fs'),path=require('path'),cp=require('child_process');
const dir=path.dirname(process.argv[1]),args=process.argv.slice(2),codex=path.basename(process.argv[1])==='codex';
const plan=path.join(dir,'plan.json'),steps=JSON.parse(fs.readFileSync(plan,'utf8')),step=steps.shift()||{};
fs.writeFileSync(plan,JSON.stringify(steps));
const prompt=fs.readFileSync(0,'utf8');
const at=args.indexOf(codex?'resume':'--resume'),id=at>=0?args[at+1]:(codex?'thread-':'session-')+Math.random().toString(16).slice(2,12);
fs.appendFileSync(path.join(dir,'calls.jsonl'),JSON.stringify({codex,args,prompt,id,cwd:process.cwd(),env:Object.keys(process.env),files:fs.readdirSync('.'),uid:process.getuid(),seesGit:(()=>{try{fs.readdirSync('../git');return true}catch{return false}})()})+'\\n');
const out=e=>console.log(JSON.stringify(e));
if(codex)out({type:'thread.started',thread_id:id});else out({type:'system',subtype:'init',session_id:id});
for(const [f,c] of Object.entries(step.write||{})){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,c);}
if(step.hang){setInterval(()=>{},1000);}
else if(step.limit){if(codex)out({type:'turn.failed',error:{message:'You have hit your usage limit.'}});else out({type:'rate_limit_event',session_id:id,rate_limit_info:{status:'rejected'}});setTimeout(()=>process.exit(1),200);}
else if(step.crash)process.exit(3);
else{const text='Finished. '+JSON.stringify(step.answer||{status:'done',summary:'Changed the value.'});
if(codex){out({type:'item.completed',item:{type:'agent_message',text}});out({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}});}
else{out({type:'assistant',session_id:id,message:{content:[{type:'text',text}]}});out({type:'result',subtype:'success',is_error:false,session_id:id,result:text,usage:{input_tokens:7,output_tokens:3}});}}
`;
const ticket = (id: string, title: string, extra = '', rows = '') => '# ' + id + ' - ' + title + '\n\n| Field | Value |\n|-------|-------|\n| **Status** | Ready |\n| **Assignee** | — |\n' + rows + '\n## Summary\n\nThe value must be two.\n' + extra + '\n## Acceptance Criteria\n\n- [ ] value.txt contains 2\n';
const APPROVE = { answer: { approved: true, findings: [] } };
const FIX = { write: { 'value.txt': '2\n' } };

class World {
  public readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-executor-'));
  public readonly remote = path.join(this.root, 'remote.git');
  public readonly seed = path.join(this.root, 'seed');
  public readonly bin = path.join(this.root, 'bin');
  public readonly config: ExecutorConfig;
  public readonly pulls: any[] = [];
  public checks: any[] = [];
  public mergeableState = 'clean';
  public repository: any = { id: 42, full_name: 'example/demo', private: true, default_branch: 'main' };
  public capacity: Record<string, number> = { Codex: 10, 'Claude Code': 10 };
  public merges = 0;
  private clock = 0;
  public readonly logs: string[] = [];

  constructor(files: Record<string, string>, objectFormat = 'sha1') {
    fs.mkdirSync(this.bin);
    for (const name of ['codex', 'claude']) fs.writeFileSync(path.join(this.bin, name), FAKE_CLI, { mode: 0o755 });
    this.plan();
    cp.execFileSync('git', ['init', '-q', '--bare', '--object-format=' + objectFormat, '-b', 'main', this.remote]);
    cp.execFileSync('git', ['clone', '-q', this.remote, this.seed], { stdio: 'ignore' });
    this.push({ 'value.txt': '1\n', 'other.txt': 'a\n', 'Tickets/Completed/DEM-1_first.md': ticket('DEM-1', 'First'), ...files });
    const p = (name: string) => path.join(this.root, name);
    fs.writeFileSync(p('token'), 'synthetic-token', { mode: 0o600 });
    fs.mkdirSync(p('actions'));
    fs.mkdirSync(p('starts'));
    fs.mkdirSync(p('published'), { mode: 0o750 });
    const provider = (id: string, kind: 'codex' | 'claude', capacityName: string) => ({ id, kind, capacityName, model: 'test-model', executable: path.join(this.bin, kind), home: this.bin, path: process.env.PATH, timeoutMinutes: 1 });
    this.config = {
      schemaVersion: 1, jobDirectory: p('jobs'), workRoot: p('work'), snapshotFile: p('snapshot.json'), capacityFile: p('capacity.json'), actionsRoot: p('actions'),
      acceptAssignmentsAfter: '2020-01-01T00:00:00Z', executionSnapshotFile: p('published/executions.json'), startRequests: { directory: p('starts'), uid: process.getuid!() },
      providers: [provider('codex', 'codex', 'Codex'), provider('claude-code', 'claude', 'Claude Code')],
      projects: [{ name: 'Demo', repository: 'example/demo', repositoryId: 42, ticketRoot: 'Tickets', credentialFile: p('token'), providers: ['codex', 'claude-code'], merge: 'auto', verify: [['grep', '-q', '2', 'value.txt']] }]
    };
    this.writeCapacity();
    this.snapshot([]);
  }
  public plan(...steps: any[]): void { fs.writeFileSync(path.join(this.bin, 'plan.json'), JSON.stringify(steps)); }
  public calls(): any[] { const f = path.join(this.bin, 'calls.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []; }
  public push(files: Record<string, string>): void {
    const git = (...a: string[]) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { cwd: this.seed, stdio: 'ignore' });
    if (this.head()) { git('fetch', '-q', 'origin'); git('checkout', '-q', '-B', 'main', 'origin/main'); }
    for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(this.seed, f)), { recursive: true }); fs.writeFileSync(path.join(this.seed, f), c); }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); git('push', '-q', 'origin', 'HEAD:main');
  }
  public git(...args: string[]): string { return cp.execFileSync('git', ['--git-dir', this.remote, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  public head(branch = 'main'): string { try { return this.git('rev-parse', '--verify', 'refs/heads/' + branch); } catch { return ''; } }
  public writeCapacity(checkedAt = new Date().toISOString()): void {
    fs.writeFileSync(this.config.capacityFile, JSON.stringify({ schemaVersion: 1, providers: Object.entries(this.capacity).map(([name, used]) => ({ name, status: 'live', source: 'test', checkedAt, windows: [{ name: 'week', unit: 'percent', used, available: 100 - used, total: 100, resetsAt: null }] })) }));
  }
  public snapshot(ready: { id: string; path: string }[]): void {
    const rows = ready.map(r => ({ id: r.id, title: r.id, column: 'Ready', status: 'Ready', priority: 'Normal', summary: 's', ticketPath: r.path.slice('Tickets/'.length) }));
    fs.writeFileSync(this.config.snapshotFile, JSON.stringify({ schemaVersion: 1, asOf: new Date().toISOString(), boards: [{ board: 'Demo', mode: 'tickets', writeEnabled: true, repository: 'example/demo', ticketRoot: 'Tickets', ready: rows.map(r => ({ id: r.id, title: r.title, priority: 'Normal', ticketPath: r.ticketPath })), blocked: [], completedCount: 1, columns: { Ready: rows.length }, tickets: rows }] }));
  }
  public action(kind: 'assign' | 'comment', value: string, ticketPath: string, at = new Date(this.clock = Math.max(Date.now(), this.clock + 1))): string {
    const id = randomUUID();
    fs.writeFileSync(path.join(this.config.actionsRoot, 'ticket-action-' + id + '.json'), JSON.stringify({ id, project: 'Demo', repository: 'example/demo', ticketPath, blobSha: 'a'.repeat(40), kind, value, requestedAt: at.toISOString() }));
    return id;
  }
  public executor(): TicketExecutor {
    return new TicketExecutor(this.config, {
      remote: () => this.remote,
      log: text => this.logs.push(text),
      request: async (_repository, token, method, suffix, body: any) => {
        assert.equal(token, 'synthetic-token');
        if (method === 'GET' && suffix === '') return this.repository;
        if (method === 'GET' && suffix.startsWith('/pulls?')) return this.pulls;
        if (method === 'POST' && suffix === '/pulls') { const pr = { number: this.pulls.length + 1, state: 'open', merged: false, body: body.body, head: { ref: body.head } }; this.pulls.push(pr); return pr; }
        if (suffix.includes('/check-runs')) return { check_runs: this.checks };
        if (suffix.includes('/status')) return { statuses: [] };
        const pr = this.pulls[Number(suffix.split('/')[2]) - 1];
        const head = this.head(pr.head.ref);
        if (method === 'GET') return { ...pr, head: { ref: pr.head.ref, sha: head }, mergeable_state: this.mergeableState };
        if (method === 'PUT' && suffix.endsWith('/merge')) {
          if (body.sha !== head) throw new GitHubError(409);
          this.merges++;
          this.git('update-ref', 'refs/heads/main', head);
          pr.merged = true; pr.state = 'closed';
          return { merged: true, sha: head };
        }
        throw new Error('Unexpected request ' + method + ' ' + suffix);
      }
    });
  }
  public jobs(): TicketJob[] { return new TicketJobStore(this.config.jobDirectory).list().jobs; }
  /** Lets waiting jobs run at once. */
  public wake(): void { const store = new TicketJobStore(this.config.jobDirectory); for (const j of store.list().jobs) if (j.notBefore) { delete j.notBefore; store.save(j); } }
  /** Runs passes until the only job stops moving. */
  public async run(passes = 1): Promise<TicketJob> {
    const e = this.executor();
    e.start();
    for (let i = 0; i < passes; i++) { this.wake(); await e.tick(); await e.settle(); }
    await e.stop();
    return this.jobs()[this.jobs().length - 1];
  }
  public remove(): void { fs.rmSync(this.root, { recursive: true, force: true }); }
}

const PATH = 'Tickets/Ready/DEM-2_value.md';
const tests: [string, () => Promise<void> | void][] = [];
const test = (name: string, run: () => Promise<void> | void) => tests.push([name, run]);
const inWorld = (name: string, files: Record<string, string>, run: (w: World) => Promise<void>) => test(name, async () => { const w = new World(files); try { await run(w); } finally { w.remove(); } });
const basic = { [PATH]: ticket('DEM-2', 'Set the value') };

inWorld('an assigned ticket is implemented, tested, reviewed by another provider and merged', basic, async w => {
  const id = w.action('assign', 'codex', PATH);
  w.plan({ write: { 'value.txt': '2\n', 'Tickets/Ready/DEM-2_value.md': 'forged' } }, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.equal(job.id, id);
  const [work, review] = w.calls();
  assert.deepEqual(job.sessions.map(s => [s.role, s.provider, s.sessionId, s.state]), [['implementation', 'codex', work.id, 'completed'], ['review', 'claude-code', review.id, 'completed']]);
  assert.ok(job.sessions.every(s => s.usageBefore?.allowed && s.usage));
  assert.equal(job.verification?.headSha, job.headSha);
  assert.equal(job.review?.headSha, job.headSha);
  const published = JSON.parse(fs.readFileSync(w.config.executionSnapshotFile!, 'utf8'));
  assert.equal(published.rows[0].state, 'completed');
  assert.equal(published.rows[0].sessions[0].sessionId, work.id);
  assert.equal(w.git('show', 'main:value.txt'), '2');
  const done = w.git('show', 'main:Tickets/Completed/DEM-2_value.md');
  assert.match(done, /\*\*Status\*\* \| Done/);
  assert.match(done, /- \[x\] value\.txt/);
  assert.match(done, /## Work Log/);
  assert.equal(w.git('ls-tree', '--name-only', 'main', PATH), '');
  assert.ok(!work.files.includes('.git') && !work.env.some((k: string) => /TOKEN|KEY|GIT/.test(k)));
  assert.ok(w.pulls[0].body.includes(work.id) && w.pulls[0].body.includes(review.id));
  // The reading taken before the session ended is not presented as usage after it.
  assert.equal(job.sessions[0].usageAfter, undefined);
  w.writeCapacity(new Date(Date.now() + 1000).toISOString());
  assert.ok((await w.run()).sessions.every(s => s.usageAfter));
});
inWorld('a second assignment or restart never starts a duplicate', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  await w.run(3);
  assert.equal(w.calls().length, 2);
  assert.equal(w.merges, 1);
  w.action('assign', 'codex', PATH);
  const again = await w.run();
  assert.equal(again.state, 'blocked');
  assert.match(again.message, /already completed/);
  assert.equal(w.calls().length, 2);
});
inWorld('failed checks and review findings go back to the same session', basic, async w => {
  w.action('assign', 'claude-code', PATH);
  w.plan({ write: { 'value.txt': '3\n' } }, FIX, { answer: { approved: false, findings: ['Add a note'] } }, { write: { 'note.txt': 'n\n' } }, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.ok(c[1].prompt.includes('exit code 1') && c[1].args.includes('--resume') && c[1].id === c[0].id);
  assert.ok(c[3].prompt.includes('Add a note') && c[3].id === c[0].id);
  assert.ok(c[2].codex && c[2].args.includes('read-only'));
  assert.notEqual(c[2].id, c[4].id);
});
inWorld('attempts are limited and a failed ticket waits for a new assignment', basic, async w => {
  w.config.maxAttempts = 2;
  w.snapshot([{ id: 'DEM-2', path: PATH }]);
  w.config.projects[0].autoStart = true;
  w.plan({ write: { 'value.txt': '3\n' } }, { crash: true });
  const job = await w.run(3);
  assert.equal(job.source, 'ready-queue');
  assert.equal(job.state, 'failed');
  assert.equal(w.jobs().length, 1);
  assert.equal(w.head(job.branch), '');
  w.plan(FIX, APPROVE);
  w.action('assign', 'auto', PATH);
  assert.equal((await w.run()).state, 'failed'); // Auto belongs to the existing router unless claimed.
  w.config.claimUnroutedAuto = true;
  assert.equal((await w.run()).state, 'completed');
  assert.equal(w.jobs().length, 2);
});
inWorld('no included usage pauses the job and names an alternative', basic, async w => {
  w.capacity.Codex = 99;
  w.writeCapacity();
  w.action('assign', 'codex', PATH);
  let job = await w.run();
  assert.equal(job.state, 'paused');
  assert.equal(job.recommendedProvider, 'claude-code');
  assert.equal(w.calls().length, 0);
  w.action('assign', 'claude-code', PATH);
  w.plan(FIX, APPROVE);
  job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.equal(w.jobs().length, 1);
  assert.deepEqual(job.sessions.map(s => s.provider), ['claude-code', 'claude-code']); // Codex stays unused for the review too.
  assert.notEqual(job.sessions[0].sessionId, job.sessions[1].sessionId);
});
inWorld('stale capacity and unconnected agents never start a session', basic, async w => {
  w.writeCapacity('2020-01-01T00:00:00Z');
  w.action('assign', 'antigravity', PATH);
  const job = await w.run();
  assert.equal(job.state, 'paused');
  assert.match(job.message, /not connected/);
  assert.equal(job.recommendedProvider, undefined);
  assert.equal(w.calls().length, 0);
});
inWorld('a usage limit during a session pauses and later resumes that session', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.plan({ limit: true, write: { 'value.txt': '2\n' } });
  let job = await w.run();
  assert.equal(job.state, 'paused');
  assert.equal(job.attempts, 0);
  w.plan({}, APPROVE);
  job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.equal(w.calls()[1].id, w.calls()[0].id);
});
inWorld('an owner question waits and the answer continues the work', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.plan({ answer: { status: 'needs-owner', question: 'Two or three?' } });
  let job = await w.run(2);
  assert.equal(job.state, 'needs-owner');
  assert.equal(job.question, 'Two or three?');
  assert.equal(w.calls().length, 1);
  w.action('comment', 'Two.', PATH);
  w.plan(FIX, APPROVE);
  job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.ok(w.calls()[1].prompt.includes('Two.'));
});
inWorld('visual work and owner-merge projects stop at a tested pull request', { [PATH]: ticket('DEM-2', 'Change the look and feel') }, async w => {
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  let job = await w.run(2);
  assert.equal(job.state, 'needs-owner');
  assert.ok(job.prNumber);
  assert.equal(w.merges, 0);
  w.pulls[0].merged = true;
  job = await w.run();
  assert.equal(job.state, 'completed');
});
inWorld('production wording asks before any usage is spent', { [PATH]: ticket('DEM-2', 'Deploy the value to production') }, async w => {
  w.action('assign', 'codex', PATH);
  assert.equal((await w.run()).state, 'needs-owner');
  assert.equal(w.calls().length, 0);
  w.action('comment', 'Yes, prepare it.', PATH);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'needs-owner');
  assert.ok(job.prNumber && !w.merges, job.message);
});
inWorld('dependencies must be completed first', { [PATH]: ticket('DEM-2', 'Set the value', '', '| **Depends On** | DEM-1, DEM-3 |\n'), 'Tickets/Ready/DEM-3_x.md': ticket('DEM-3', 'x') }, async w => {
  w.action('assign', 'codex', PATH);
  const job = await w.run();
  assert.equal(job.state, 'paused');
  assert.match(job.message, /DEM-3/);
  assert.ok(!job.message.includes('DEM-1'));
});
inWorld('a CI-only project merges on its required checks', basic, async w => {
  Object.assign(w.config.projects[0], { verify: undefined, requiredChecks: ['build'] });
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  assert.equal((await w.run()).state, 'awaiting-ci');
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'failure', output: { summary: 'line 3 broke' } }];
  w.plan({ write: { 'value.txt': '2 \n' } }, APPROVE);
  let job = await w.run(2);
  assert.ok(w.calls()[2].prompt.includes('line 3 broke'));
  assert.equal(w.merges, 0);
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  // The failed run above was reported again for the new commit, so finish that round first.
  w.plan({ write: { 'value.txt': '2\n\n' } }, APPROVE);
  job = await w.run(3);
  assert.equal(job.state, 'completed', job.message);
});
inWorld('a moved default branch is merged; only real conflicts go back to the agent', basic, async w => {
  Object.assign(w.config.projects[0], { requiredChecks: ['build'] });
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  await w.run();
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  w.push({ 'other.txt': 'b\n', [PATH]: basic[PATH] + '\n## Factory comment\n\nhello\n' });
  w.mergeableState = 'behind';
  let job = await w.run();
  assert.equal(job.state, 'queued');
  w.mergeableState = 'clean';
  // Hold the merge so that a second, conflicting change can land.
  w.checks = [];
  job = await w.run();
  assert.equal(job.state, 'awaiting-ci', job.message);
  assert.equal(w.calls().length, 2, 'a clean merge needs no new session');
  assert.equal(w.git('show', job.branch + ':other.txt'), 'b');
  assert.match(w.git('show', job.branch + ':Tickets/Completed/DEM-2_value.md'), /hello/);
  w.push({ 'value.txt': '7\n' });
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  w.mergeableState = 'dirty';
  await w.run();
  w.mergeableState = 'clean';
  w.plan({ write: { 'value.txt': '2 7\n' } }, APPROVE);
  job = await w.run(2);
  assert.equal(job.state, 'completed', job.message);
  assert.ok(w.calls()[2].prompt.includes('value.txt'));
  assert.equal(w.git('show', 'main:value.txt'), '2 7');
});
inWorld('workflow edits and secrets are never pushed', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.plan({ write: { 'value.txt': '2\n', '.github/workflows/x.yml': 'on: push\n' } });
  assert.match((await w.run()).message, /\.github/);
  w.action('assign', 'codex', PATH);
  w.plan({ write: { 'value.txt': 'ghp_' + 'a'.repeat(36) + '\n' } });
  const job = await w.run();
  assert.equal(job.state, 'blocked');
  assert.match(job.message, /secret/);
  assert.equal(w.pulls.length, 0);
  assert.equal(w.head(job.branch), '');
});
inWorld('a stopped executor leaves an interrupted job that resumes', basic, async w => {
  w.action('assign', 'claude-code', PATH);
  w.plan({ hang: true });
  const e = w.executor();
  e.start();
  assert.throws(() => w.executor().start(), /Another executor/);
  await e.tick();
  for (let i = 0; i < 100 && !w.jobs()[0].sessions[0]?.sessionId; i++) await new Promise(r => setTimeout(r, 50));
  const live = w.jobs()[0].sessions[0];
  assert.equal(live.state, 'running');
  assert.equal(readTicketExecutions(w.config.jobDirectory).rows[0].sessions[0].active, true);
  assert.equal(readTicketExecutions(w.config.jobDirectory, Date.now() + 10 * 60000).rows[0].sessions[0].active, false);
  await e.stop();
  assert.equal(processStart(live.pid!), undefined);
  assert.equal(w.jobs()[0].state, 'interrupted');
  // Same outcome when the process died without a chance to write anything.
  const store = new TicketJobStore(w.config.jobDirectory), crashed = store.list().jobs[0];
  crashed.state = 'implementing'; crashed.sessions[0].state = 'running'; delete crashed.sessions[0].finishedAt;
  store.save(crashed);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.equal(job.sessions[0].state, 'interrupted');
  assert.equal(w.calls()[1].id, live.sessionId);
});
inWorld('history, the older lane and other repositories are ignored', basic, async w => {
  w.config.acceptAssignmentsAfter = new Date(Date.now() - 3600000).toISOString();
  w.action('assign', 'codex', PATH, new Date(Date.now() - 7200000));
  await w.run();
  w.action('assign', 'devin-cli', PATH);
  await w.run();
  assert.equal(w.jobs().length, 0);
  w.action('assign', 'codex', PATH);
  w.repository.id = 43;
  assert.equal((await w.run()).state, 'blocked');
  assert.equal(w.calls().length, 0);
});
inWorld('a start request from the API runs once and settles earlier assignments', basic, async w => {
  const starts = w.config.startRequests!.directory;
  w.action('assign', 'claude-code', PATH, new Date(Date.now() - 60000));
  const { id } = writeStartRequest(starts, { repository: 'example/demo', ticketPath: PATH, agent: 'auto' });
  fs.writeFileSync(path.join(starts, 'start-' + randomUUID() + '.json'), '{"schemaVersion":1}');
  w.plan(FIX, APPROVE);
  const job = await w.run(3);
  assert.equal(job.state, 'completed', job.message);
  assert.deepEqual([job.id, job.source, w.jobs().length], [id, 'api', 1]);
  assert.deepEqual(fs.readdirSync(starts), []);
  writeStartRequest(starts, { repository: 'example/demo', ticketPath: PATH, agent: 'codex' });
  w.config.startRequests!.uid = 12345; // Only files from the service's own account count.
  await w.run();
  assert.equal(w.jobs().length, 1);
});
inWorld('a public repository needs explicit permission', basic, async w => {
  w.repository.private = false;
  w.action('assign', 'codex', PATH);
  assert.match((await w.run()).message, /public/);
});

if (process.getuid?.() === 0) inWorld('agents and checks run without access to the executor account', basic, async w => {
  fs.chmodSync(w.root, 0o711);
  cp.execFileSync('chown', ['-R', '65534:65534', w.bin]);
  for (const p of w.config.providers) { p.uid = 65534; p.gid = 65534; }
  w.config.projects[0].verify!.push(['sh', '-c', 'test "$(id -u)" = 65534 && ! ls ../git']);
  validateExecutorConfig(w.config, true);
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.ok(w.calls().every(c => c.uid === 65534 && !c.seesGit));
});

test('a repository with SHA-256 object names completes the same lifecycle', async () => {
  const w = new World(basic, 'sha256');
  try {
    w.action('assign', 'codex', PATH);
    w.plan(FIX, APPROVE);
    const job = await w.run();
    assert.equal(job.state, 'completed', job.message);
    assert.equal(job.headSha?.length, 64);
  } finally { w.remove(); }
});

test('command lines keep to included usage and isolate project settings', () => {
  const p: any = { kind: 'codex', model: 'm', extraArgs: ['-c', 'x=1'] };
  assert.deepEqual(sessionArgs(p, 'write', 'thread-1234').slice(-4), ['x=1', 'resume', 'thread-1234', '-']);
  assert.ok(sessionArgs(p, 'write').includes('forced_login_method="chatgpt"'));
  const claude = sessionArgs({ ...p, kind: 'claude' }, 'read-only');
  assert.ok(claude.includes('--strict-mcp-config') && claude.includes('dontAsk') && !claude.includes('Bash'));
  assert.throws(() => sessionArgs(p, 'write', '--evil arg'));
});
test('event streams report identity, overage and failure', () => {
  const claude = new SessionEventReader('claude');
  claude.line('not json');
  claude.line('{"type":"system","subtype":"init","session_id":"abcdefgh-1"}');
  claude.line('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","isUsingOverage":true}}');
  assert.equal(claude.sessionId, 'abcdefgh-1');
  assert.equal(claude.limitReached, true);
  const codex = new SessionEventReader('codex');
  codex.line('{"type":"turn.failed","error":{"message":"model broke"}}');
  assert.equal(codex.error, 'model broke');
  assert.equal(codex.limitReached, false);
  assert.deepEqual(finalJson('a {"x":1} b {"approved":false,"findings":["{"]}'), { approved: false, findings: ['{'] });
  assert.equal(finalJson('none'), undefined);
});
test('unsafe configuration is refused', () => {
  const w = new World(basic);
  try {
    assert.doesNotThrow(() => validateExecutorConfig(w.config, false));
    assert.throws(() => validateExecutorConfig(w.config, true), /uid/);
    assert.throws(() => validateExecutorConfig({ ...w.config, providers: [{ ...w.config.providers[0], environment: { OPENAI_API_KEY: 'x' } }] }, false), /environment/);
    assert.throws(() => validateExecutorConfig({ ...w.config, projects: [{ ...w.config.projects[0], verify: [] }] }, false), /merge automatically/);
    assert.throws(() => validateExecutorConfig({ ...w.config, acceptAssignmentsAfter: '' }, false), /acceptAssignmentsAfter/);
    const example = JSON.parse(fs.readFileSync('examples/executor.json.example', 'utf8'));
    assert.doesNotThrow(() => validateExecutorConfig(example, true));
  } finally { w.remove(); }
});

(async () => {
  let failed = 0;
  for (const [name, run] of tests.filter(([n]) => n.includes(process.argv[2] || ''))) {
    try { await run(); console.log('  ok  ' + name); }
    catch (e) { failed++; console.error('  FAIL ' + name + '\n', e); }
  }
  console.log('Ticket executor: ' + (tests.length - failed) + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
})();
