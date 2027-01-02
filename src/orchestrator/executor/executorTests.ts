import { checkCapacity, rememberReadings } from './capacityGate';
import { dependencyIds, takenIds, workLogText } from './ticketChange';
import * as assert from 'node:assert/strict';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { ExecutorConfig, validateExecutorConfig } from './config';
import { TicketJob, TicketJobStore } from './jobStore';
import { sessionArgs, finalJson, processStart } from './providerSession';
import { AcpReader, permits } from './acpSession';
import { SessionEventReader } from './sessionEvents';
import { writeStartRequest } from './startRequests';
import { TicketExecutor } from './ticketExecutor';
import { TicketActionStore } from '../dashboard/ticketActions';
import { GitHubError, limitEnds } from '../dashboard/ticketPublisher';
import { readExecutorAgents, readTicketExecutions } from '../dashboard/ticketExecutions';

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
if(step.leave){const c=cp.spawn('sleep',['300'],{detached:true,stdio:'ignore'});c.unref();fs.writeFileSync(step.leave,String(c.pid));}
const at=args.indexOf(codex?'resume':'--resume'),id=at>=0?args[at+1]:(codex?'thread-':'session-')+Math.random().toString(16).slice(2,12);
fs.appendFileSync(path.join(dir,'calls.jsonl'),JSON.stringify({codex,args,prompt,id,cwd:process.cwd(),env:Object.keys(process.env),files:fs.readdirSync('.'),uid:process.getuid(),seesGit:(()=>{try{fs.readdirSync('../git');return true}catch{return false}})()})+'\\n');
const out=e=>console.log(JSON.stringify(e));
if(codex)out({type:'thread.started',thread_id:id});else out({type:'system',subtype:'init',session_id:id});
for(const [f,c] of Object.entries(step.write||{})){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,c);}
if(step.hang){setInterval(()=>{},1000);}
else if(step.limit){if(codex)out({type:'turn.failed',error:{message:'You have hit your usage limit.'}});else out({type:'rate_limit_event',session_id:id,rate_limit_info:{status:'rejected'}});setTimeout(()=>process.exit(1),200);}
else if(step.killed)setTimeout(()=>process.kill(process.pid,'SIGKILL'),200);
else if(step.crash)process.exit(3);
else{const text='Finished. '+JSON.stringify(step.answer||{status:'done',summary:'Changed the value.'});
if(codex){out({type:'item.completed',item:{type:'agent_message',text}});out({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}});}
else{out({type:'assistant',session_id:id,message:{content:[{type:'text',text}]}});out({type:'result',subtype:'success',is_error:false,session_id:id,result:text,usage:{input_tokens:7,output_tokens:3}});}}
`;
/** Speaks the newline-delimited JSON of `agy` and of `devin acp`, as recorded from real runs. */
const FAKE_AGENT = `#!/usr/bin/env node
const fs=require('fs'),path=require('path'),cp=require('child_process'),readline=require('readline');
const dir=path.dirname(process.argv[1]),args=process.argv.slice(2),agy=path.basename(process.argv[1])==='agy',cloud=args.includes('--cloud');
const out=e=>console.log(JSON.stringify(e));
const next=()=>{const plan=path.join(dir,'plan.json'),steps=JSON.parse(fs.readFileSync(plan,'utf8')),step=steps.shift()||{};fs.writeFileSync(plan,JSON.stringify(steps));if(step.sneak)try{fs.writeFileSync(step.sneak,'x');sneaked='written'}catch(e){sneaked=e.code}return step};let sneaked;
const record=(prompt,id,extra)=>fs.appendFileSync(path.join(dir,'calls.jsonl'),JSON.stringify({args,prompt,id,cloud,files:fs.readdirSync('.'),sneaked,...extra})+'\\n');
const write=(root,files)=>{for(const [f,c] of Object.entries(files||{})){const p=path.join(root,f);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,c)}};
const answer=step=>'Finished. '+JSON.stringify(step.answer||{status:'done',summary:'Changed the value.'});
const input=readline.createInterface({input:process.stdin});
if(agy)input.once('line',line=>{
 const at=args.indexOf('--conversation'),id=at>=0?args[at+1]:'conversation-1',step=next();record(JSON.parse(line).message.content,id);
 out({event:'init',conversation_id:id,init:{}});write('.',step.write);
 out({event:'step_update',step_update:{conversation_id:id,step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'x'}});
 out({event:'result',result:{conversation_id:id,status:step.limit?'ERROR':'SUCCESS',error:step.limit?'Quota exhausted':undefined,response:answer(step),usage:{input_tokens:4,output_tokens:2}}});
});
else{
 let id='amber-fox',chosen={},waiting=null;const options=()=>[{id:'repos',currentValue:chosen.repos||'',options:[{value:'repo-1',name:'Example/Demo'}]},{id:'devin_version',currentValue:chosen.devin_version||'costly'}];
 const update=u=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update:u}}),say=text=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
 input.on('line',line=>{const m=JSON.parse(line),reply=result=>out({jsonrpc:'2.0',id:m.id,result});
  if(m.method==='initialize')reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
  else if(m.method==='session/new')reply({sessionId:id,configOptions:options()});
  else if(m.method==='session/load'){id=m.params.sessionId;say('Old answer {"status":"blocked"}');reply({configOptions:options()});}
  else if(m.method==='session/set_config_option'){chosen[m.params.configId]=m.params.value;reply({configOptions:options()});}
  else if(m.method==='session/set_mode'){chosen.mode=m.params.modeId;reply({});}
  else if(m.method==='session/prompt'){
   const step=next(),prompt=m.params.prompt[0].text;record(prompt,id,{chosen});
   const finish=()=>{
    if(step.lost)return out({jsonrpc:'2.0',id:m.id,error:{code:-1,message:'Devin cloud connection lost while session/prompt was in flight (closed by server)'}});
    if(step.limit)return out({jsonrpc:'2.0',id:m.id,error:{code:-1,message:'Internal error',data:'You are out of quota.'}});
    if(cloud&&step.write){const branch=/existing branch (\\S+)\\./.exec(prompt)[1],merge=/Merge commit (\\S+) /.exec(prompt),clone=fs.mkdtempSync(path.join(dir,'clone-')),git=(...a)=>cp.spawnSync('git',['-c','user.name=c','-c','user.email=c@localhost',...a],{cwd:clone});
     git('clone','-q','-b',branch,fs.readFileSync(path.join(dir,'remote.txt'),'utf8'),'.');if(step.newerBase)git('merge','-q','origin/main');if(merge)git('merge',merge[1]);write(clone,step.write);git('add','-A');git('commit','-q','-m','cloud');git('push','-q','origin',step.elsewhere?'HEAD:refs/heads/elsewhere':'HEAD');}
    else write('.',step.write);
    say('Thinking. ');update({sessionUpdate:'tool_call',toolCallId:'t'});if(!cloud)say(answer(step));
    reply({stopReason:'end_turn',usage:{inputTokens:9,outputTokens:3}});if(cloud)setTimeout(()=>{update({sessionUpdate:'session_info_update',_meta:{'cognition.ai/statusEnum':'blocked','cognition.ai/everythingDone':true}});say(answer(step))},100);
   };
   if(step.ask){waiting={ask:[...step.ask],finish};out({jsonrpc:'2.0',id:'p0',method:'session/request_permission',params:{sessionId:id,toolCall:{_meta:{'cognition.ai/permissionRule':step.ask[0]}},options:[{optionId:'session',kind:'allow_always'},{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]}});}
   else finish();
  }else if(m.id==='p0'){fs.appendFileSync(path.join(dir,'permissions.txt'),m.result.outcome.optionId);waiting.finish();}
 });
}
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
  /** Path parts that GitHub answers with 403. */
  public denied: string[] = [];
  /** When set, GitHub's request limit is used up until then. */
  public limitedUntil?: number;
  public freeBytes = 2 ** 40;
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
    for (const name of ['agy', 'devin']) fs.writeFileSync(path.join(this.bin, name), FAKE_AGENT, { mode: 0o755 });
    fs.writeFileSync(path.join(this.bin, 'remote.txt'), this.remote);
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
  /** Adds one of the ACP or Antigravity providers to the project. */
  public connect(id: string, kind: 'antigravity' | 'devin' | 'devin-cloud', more: object = {}): void {
    const capacityName = kind === 'antigravity' ? 'Antigravity' : 'Devin Pro';
    this.capacity[capacityName] = 10;
    this.writeCapacity();
    this.config.providers.push({ ...this.config.providers[0], id, kind, capacityName, executable: path.join(this.bin, kind === 'antigravity' ? 'agy' : 'devin'), ...more });
    this.config.projects[0].providers.push(id);
    validateExecutorConfig(this.config, false);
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
      freeBytes: () => this.freeBytes,
      log: text => this.logs.push(text),
      request: async (_repository, token, method, suffix, body: any) => {
        assert.equal(token, 'synthetic-token');
        if (this.limitedUntil && suffix !== '') throw new GitHubError(403, undefined, this.limitedUntil);
        if (method === 'GET' && suffix === '') return this.repository;
        if (method === 'GET' && suffix.startsWith('/pulls?')) return this.pulls;
        if (method === 'POST' && suffix === '/pulls') { const pr = { number: this.pulls.length + 1, state: 'open', merged: false, body: body.body, head: { ref: body.head } }; this.pulls.push(pr); return pr; }
        if (this.denied.some(d => suffix.includes(d))) throw new GitHubError(403);
        if (suffix.includes('/check-runs')) return { check_runs: this.checks };
        if (suffix.startsWith('/actions/runs?')) return { workflow_runs: this.checks.length ? [{ id: 5 }] : [] };
        if (suffix.startsWith('/actions/runs/5/jobs')) return { jobs: this.checks.map(({ output, ...job }) => ({ ...job, steps: [{ name: 'lint', conclusion: 'success' }, { name: 'unit', conclusion: job.conclusion }] })) };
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
  assert.equal(w.jobs().length, 1); // The same job continues.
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
inWorld('no local session starts on a full disk', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.freeBytes = 100 * 2 ** 20;
  let job = await w.run();
  assert.deepEqual([job.state, job.attempts, job.sessions.length], ['paused', 0, 0], job.message);
  assert.match(job.message, /disk is almost full/);
  w.freeBytes = 2 ** 40;
  w.plan(FIX, APPROVE);
  job = await w.run();
  assert.equal(job.state, 'completed', job.message);
});
inWorld('another agent takes over the work that no commit has yet', basic, async w => {
  w.config.claimUnroutedAuto = true;
  w.connect('cloud', 'devin-cloud');
  w.config.projects[0].providers = ['codex', 'cloud', 'claude-code'];
  w.action('assign', 'auto', PATH);
  w.plan({ limit: true, write: { 'value.txt': '2\n', 'half.txt': 'x\n' } });
  const first = await w.run();
  assert.deepEqual([first.state, first.provider, first.unsaved], ['paused', 'codex', true], first.message);
  w.capacity.Codex = 99;
  w.writeCapacity();
  w.plan({}, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.equal(job.sessions[1].provider, 'claude-code'); // Not the cloud agent, which cannot see these files.
  assert.ok(c[1].files.includes('half.txt') && c[1].prompt.includes('Another agent left unfinished'));
  assert.deepEqual([w.git('show', 'main:value.txt'), w.git('show', 'main:half.txt')], ['2', 'x']);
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
inWorld('a dependency field that says none does not hold a ticket back', { [PATH]: ticket('DEM-2', 'Set the value', '', '| **Depends On** | — (three.js is already in site/lib, see DEM-9) |\n') }, async w => {
  const ids = (field: string) => dependencyIds(field.split(',').map(s => s.trim()));
  for (const none of ['', '—', '-', 'None', 'none yet', 'Ingen', 'N/A', '— (a, b)', '– inget kvar']) assert.deepEqual(ids(none), [], none);
  assert.deepEqual(ids('DEM-1 (first), DEM-3 and DEM-4; A-B-12'), ['DEM-1', 'DEM-3', 'DEM-4', 'A-B-12']);
  assert.deepEqual(ids('T0, the new login page'), ['T0', 'the new login page']);
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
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
inWorld('checks are read from GitHub Actions when check runs are refused', basic, async w => {
  Object.assign(w.config.projects[0], { requiredChecks: ['build'] });
  w.denied = ['/check-runs', '/status'];
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  assert.equal((await w.run()).state, 'awaiting-ci');
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'failure' }];
  w.plan({ write: { 'value.txt': '2 \n' } }, APPROVE);
  await w.run(2);
  assert.ok(w.calls()[2].prompt.includes('Failed steps: unit.'));
  assert.equal(w.merges, 0);
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  w.plan({ write: { 'value.txt': '2\n\n' } }, APPROVE);
  const job = await w.run(3);
  assert.equal(job.state, 'completed', job.message);
});
inWorld('a finished change goes to the owner when no check can be read', basic, async w => {
  Object.assign(w.config.projects[0], { requiredChecks: ['build'] });
  w.denied = ['/check-runs', '/status', '/actions/'];
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'needs-owner', job.message);
  assert.match(job.question!, /check build/);
  assert.ok(job.prUrl);
  assert.equal(w.merges, 0);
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
for (const kind of ['antigravity', 'devin'] as const) inWorld(kind + ' implements, resumes its session and reviews', basic, async w => {
  w.connect('agent', kind);
  w.config.projects[0].providers = ['agent'];
  w.action('assign', 'agent', PATH);
  w.plan({ write: { 'value.txt': '3\n' } }, FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.ok(c[1].id === c[0].id && c[1].prompt.includes('exit code 1'));
  assert.ok(job.sessions.every(s => s.provider === 'agent' && s.sessionId && s.usage?.inputTokens));
  assert.equal(job.sessions[0].lastMessage, 'Changed the value.');
  if (kind === 'devin') assert.equal(c[2].chosen.mode, 'ask');
  else assert.ok(!c[2].args.includes('--dangerously-skip-permissions') && c[2].args.includes('{"useG1Credits":false}'));
});
inWorld('a session that is cut off continues without losing an attempt', basic, async w => {
  w.connect('cloud', 'devin-cloud');
  w.action('assign', 'cloud', PATH);
  w.plan({ lost: true });
  let job = await w.run();
  assert.deepEqual([job.state, job.attempts, job.sessions[0].state], ['interrupted', 0, 'interrupted'], job.message);
  assert.match(job.message, /connection lost.*tried again\.$/);
  assert.ok(Date.parse(job.notBefore!) > Date.now());
  const branch = job.cloudBranch;
  w.plan({ ...FIX, answer: undefined }, APPROVE);
  job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.equal(c[1].id, c[0].id);
  assert.ok(branch && c[1].prompt.includes('existing branch ' + branch + '.'));
});
inWorld('work that a cloud session pushed after its job failed is taken over', basic, async w => {
  w.connect('cloud', 'devin-cloud');
  w.config.maxAttempts = 1;
  w.action('assign', 'cloud', PATH);
  w.plan({});
  const failed = await w.run(2);
  assert.equal(failed.state, 'failed', failed.message);
  // The abandoned session finishes later.
  const clone = fs.mkdtempSync(path.join(w.root, 'late-')), git = (...a: string[]) => cp.execFileSync('git', ['-c', 'user.name=c', '-c', 'user.email=c@localhost', ...a], { cwd: clone });
  git('clone', '-q', '-b', failed.cloudBranch!, w.remote, '.');
  fs.writeFileSync(path.join(clone, 'value.txt'), '2\n');
  git('add', '-A'); git('commit', '-q', '-m', 'late'); git('push', '-q', 'origin', 'HEAD');
  w.push({ 'other.txt': 'b\n' });
  w.action('assign', 'cloud', PATH);
  w.plan({ answer: { status: 'done', summary: 'Complete already.' } }, APPROVE);
  const job = await w.run();
  assert.notEqual(job.id, failed.id);
  assert.equal(job.state, 'completed', job.message);
  assert.ok(w.calls()[1].prompt.includes('unfinished, unreviewed work'));
  assert.equal(w.git('show', job.branch + ':value.txt'), '2');
  assert.equal(w.calls().length, 3);
});
inWorld('new tickets that a ticket asks for are kept; other board edits are not', basic, async w => {
  w.action('assign', 'codex', PATH);
  const draft = 'Tickets/Needs further specification/DEM-9_follow-up.md';
  w.plan({ write: { 'value.txt': '2\n', 'Tickets/Ready/DEM-2_copy.md': '# Copy', [PATH]: 'forged', 'Tickets/Ready/note.txt': 'x' } },
    { write: { [draft]: '# DEM-9: Follow-up\n' } }, APPROVE);
  const first = await w.run();
  assert.ok(w.calls()[1].prompt.includes('already have: DEM-2'), first.message);
  assert.equal(first.state, 'failed'); // The colliding file is still there, so the agent is asked again until its attempts are used.
});
inWorld('a new ticket reaches the default branch with the change', basic, async w => {
  const draft = 'Tickets/Needs further specification/DEM-9_follow-up.md';
  w.action('assign', 'codex', PATH);
  w.plan({ write: { 'value.txt': '2\n', [draft]: '# DEM-9: Follow-up\n', [PATH]: 'forged', 'Tickets/Ready/note.txt': 'x' } }, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  assert.equal(w.git('show', 'main:' + draft), '# DEM-9: Follow-up');
  assert.ok(w.calls()[w.calls().length - 1].prompt.includes('DEM-9: Follow-up'));
  const board = w.git('ls-tree', '-r', '--name-only', 'main', 'Tickets/');
  assert.ok(!board.includes('note.txt') && !w.git('show', 'main:Tickets/Completed/DEM-2_value.md').includes('forged'));
});
test('a new ticket may not reuse an ID', () => {
  assert.deepEqual(takenIds(['T/a/FEAT-9_x.md', 'T/a/feat-2_y.md', 'T/a/FEAT-9_z.md', 'T/a/notes.md'], ['T/b/FEAT-2_old.md', 'T/b/README.md']), ['FEAT-2', 'FEAT-9']);
});
inWorld('a failed job that is assigned again continues from its work', basic, async w => {
  const reject = { answer: { approved: false, findings: ['Say why it is two.'] } };
  w.config.maxAttempts = 1;
  const first = w.action('assign', 'codex', PATH);
  w.plan(FIX, reject);
  const failed = await w.run(2);
  assert.deepEqual([failed.state, !!failed.headSha], ['failed', true], failed.message);
  const second = w.action('assign', 'codex', PATH);
  w.plan({ write: { 'why.txt': 'x\n' } }, APPROVE);
  const job = await w.run();
  assert.deepEqual([job.id, job.state, w.jobs().length], [first, 'completed', 1], job.message);
  assert.ok(job.requestIds.includes(second));
  const c = w.calls();
  assert.ok(c[2].id === c[0].id && c[2].prompt.includes('Say why it is two.'));
  assert.deepEqual([w.git('show', 'main:value.txt'), w.git('show', 'main:why.txt')], ['2', 'x']);
});
inWorld('a job that its agent blocked continues with its unsaved work, one that a check blocked does not', basic, async w => {
  const first = w.action('assign', 'codex', PATH);
  w.plan(FIX, { answer: { approved: false, findings: ['Say why it is two.'] } }, { write: { 'why.txt': 'x\n' }, answer: { status: 'blocked', summary: 'No way forward.' } });
  const blocked = await w.run();
  assert.deepEqual([blocked.state, blocked.message], ['blocked', 'No way forward.']);
  await new Promise(r => setTimeout(r, 5));
  w.action('comment', 'Use the second door.', PATH);
  w.action('assign', 'codex', PATH);
  w.plan({ write: { '.github/workflows/x.yml': 'x\n' } });
  const refused = await w.run();
  assert.deepEqual([refused.id, refused.state, w.jobs().length], [first, 'blocked', 1], refused.message);
  const c = w.calls();
  assert.ok(c[3].id === c[0].id && c[3].prompt.includes('Say why it is two.') && c[3].prompt.includes('No way forward.') && c[3].prompt.includes('The owner wrote since then:\nUse the second door.'));
  assert.equal(fs.readFileSync(path.join(w.config.workRoot, first, 'work', 'why.txt'), 'utf8'), 'x\n');
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  await w.run();
  assert.equal(w.jobs().length, 2);
});
inWorld('a session that exceeds its time limit continues with its work, and nothing it started stays behind', basic, async w => {
  w.action('assign', 'codex', PATH);
  for (const p of w.config.providers) p.timeoutMinutes = 0.03;
  w.plan({ write: { 'value.txt': '2\n' }, leave: 'pid.txt', hang: true });
  const stopped = await w.run();
  assert.deepEqual([stopped.state, stopped.attempts, stopped.cutOffs], ['interrupted', 0, 1], stopped.message);
  assert.match(stopped.message, /time limit/);
  const tree = path.join(w.config.workRoot, stopped.id, 'work'), pid = Number(fs.readFileSync(path.join(tree, 'pid.txt'), 'utf8'));
  for (let i = 0; i < 40 && processStart(pid); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(processStart(pid), undefined);
  assert.equal(fs.readFileSync(path.join(tree, 'value.txt'), 'utf8'), '2\n');
  for (const p of w.config.providers) p.timeoutMinutes = 1;
  w.plan({}, APPROVE);
  assert.equal((await w.run()).state, 'completed');
  const c = w.calls();
  assert.equal(c[1].id, c[0].id);
});
inWorld('a used-up GitHub request limit is waited out and never counts as an error', basic, async w => {
  const headers = (h: Record<string, string>) => new Headers(h), now = 1_800_000_000_000;
  assert.equal(limitEnds(403, headers({ 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': '1800001200' }), now), undefined);
  assert.equal(limitEnds(403, headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800001200' }), now), now + 1200000);
  assert.equal(limitEnds(429, headers({ 'retry-after': '30' }), now), now + 30000);
  assert.equal(limitEnds(404, headers({ 'retry-after': '30' }), now), undefined);
  w.config.projects[0].merge = 'owner';
  w.action('assign', 'codex', PATH);
  w.plan(FIX, APPROVE);
  const until = Date.now() + 20 * 60000;
  w.limitedUntil = until;
  let job = await w.run();
  assert.deepEqual([job.state, job.errors || 0, job.notBefore], ['paused', 0, new Date(until + 10000).toISOString()], job.message);
  assert.match(job.message, /request limit/);
  w.limitedUntil = undefined;
  job = await w.run();
  assert.equal(job.state, 'needs-owner', job.message);
  w.limitedUntil = until;
  job = await w.run();
  assert.deepEqual([job.state, job.errors || 0, job.notBefore], ['needs-owner', 0, new Date(until + 10000).toISOString()]);
  w.limitedUntil = undefined;
  assert.ok(fs.existsSync(path.join(w.config.workRoot, job.id)));
  w.pulls[0].merged = true;
  assert.equal((await w.run()).state, 'completed');
  assert.ok(!fs.existsSync(path.join(w.config.workRoot, job.id))); // Merged by the owner: the workspace is not needed any more.
});
inWorld('a killed process continues in its session, but not for ever', basic, async w => {
  w.action('assign', 'codex', PATH);
  w.plan({ killed: true, write: { 'value.txt': '2\n' } }, { killed: true }, { killed: true });
  let job = await w.run(3);
  assert.deepEqual([job.state, job.attempts, job.cutOffs], ['interrupted', 0, 3], job.message);
  assert.equal(w.calls()[1].files.includes('value.txt'), true); // The work so far is still there.
  w.plan({ killed: true }, { write: { 'value.txt': '2\n' } }, APPROVE);
  job = await w.run();
  assert.deepEqual([job.state, job.attempts], ['completed', 2], job.message);
  const ids = w.calls().filter(c => c.codex).map(c => c.id);
  assert.ok(ids.slice(0, 4).every(id => id === ids[0]) && ids[4] !== ids[0]);
});
inWorld('a used-up Devin or Antigravity allowance pauses the job', basic, async w => {
  w.connect('agy', 'antigravity');
  w.connect('devin', 'devin');
  for (const agent of ['agy', 'devin']) {
    w.action('assign', agent, PATH);
    w.plan({ limit: true });
    const job = await w.run();
    assert.equal(job.state, 'paused', job.message);
    assert.match(job.message, new RegExp(agent + ' reached its included usage limit'));
  }
});
inWorld('a cloud session works on its own branch and gets the same checks', basic, async w => {
  w.connect('cloud', 'devin-cloud', { sessionOptions: { devin_version: 'included' } });
  w.config.projects[0].providers = ['cloud', 'codex'];
  w.action('assign', 'cloud', PATH);
  w.push({ 'other.txt': 'b\n' });
  w.plan({}, { write: { 'value.txt': '3\n', 'Tickets/Ready/DEM-2_value.md': 'forged' } }, FIX, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.deepEqual(c.map(x => !!x.cloud), [true, true, true, false]); // The review never runs in the cloud.
  assert.deepEqual(c[0].chosen, { repos: 'repo-1', devin_version: 'included' });
  assert.ok(c[1].prompt.includes('Nothing was pushed') && c[2].prompt.includes('exit code 1') && c[2].id === c[0].id);
  assert.deepEqual(c[0].files, []);
  assert.equal(w.git('show', 'main:value.txt'), '2');
  assert.match(w.git('show', 'main:Tickets/Completed/DEM-2_value.md'), /Status\*\* \| Done/);
  assert.equal(w.git('for-each-ref', '--format=%(refname)', 'refs/heads/factory').includes('-cloud-'), false);
});
inWorld('a cloud session can correct only its summary after a rejected review', basic, async w => {
  w.connect('cloud', 'devin-cloud');
  w.action('assign', 'cloud', PATH);
  const reject = { answer: { approved: false, findings: ['DEM-2_value.md: the search result is not recorded'] } };
  const full = 'The search found three references. ' + 'Checked one more file. '.repeat(40) + 'Links resolve.';
  w.plan({ ...FIX, answer: { status: 'done', summary: 'First.' } }, reject, { answer: { status: 'done', summary: full } }, APPROVE);
  const job = await w.run();
  assert.equal(job.state, 'completed', job.message);
  const c = w.calls();
  assert.equal(c.length, 4);
  assert.ok(c[2].prompt.includes('the search result is not recorded') && c[2].prompt.includes('push nothing'));
  assert.ok(c[1].prompt.includes('wrote its work log entry'));
  const done = w.git('show', 'main:Tickets/Completed/DEM-2_value.md');
  assert.ok(done.includes(full) && !done.includes('independently reviewed'));
});
test('one failed reading falls back to the last live one while that is recent', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-')), 'capacity.json'), now = Date.now(), last = new Map();
  const write = (status: string, used: number | null, minutesAgo: number) => fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, providers: [{ name: 'Devin Max', status, source: 'test', checkedAt: new Date(now - minutesAgo * 60000).toISOString(), windows: used === null ? [] : [{ name: 'day', unit: 'percent', used, available: 100 - used, total: 100, resetsAt: null }] }] }));
  const check = (at = now) => checkCapacity(file, { id: 'max', capacityName: 'Devin Max' } as any, 30, at, last);
  write('unavailable', null, 0);
  assert.equal(check().allowed, false);
  write('live', 4, 15); rememberReadings(file, last);
  write('unavailable', null, 0); rememberReadings(file, last);
  assert.deepEqual([check().allowed, check().usedPercent, check().observedAt], [true, 4, new Date(now - 15 * 60000).toISOString()]);
  assert.match(check(now + 16 * 60000).reason, /unavailable/);
  write('live', 95, 1); rememberReadings(file, last);
  write('offline', null, 0);
  assert.equal(check().allowed, false);
  write('unavailable', null, 0);
  assert.match(check().reason, /95%/);
});
test('a long work log entry ends after a whole sentence', () => {
  assert.equal(workLogText('One  line.\nTwo.'), 'One line. Two.');
  assert.equal(workLogText('First sentence is here. Second sentence is too long', 40), 'First sentence is here.');
  assert.equal(workLogText('word '.repeat(20), 40), 'word word word word word word word ...');
  assert.ok(workLogText('x'.repeat(5000)).length <= 2000);
});
inWorld('a cloud session may start from a newer default branch and resolves conflicts', basic, async w => {
  w.connect('cloud', 'devin-cloud');
  w.config.projects[0].requiredChecks = ['build'];
  w.action('assign', 'cloud', PATH);
  w.plan(FIX, APPROVE);
  await w.run();
  w.push({ 'value.txt': '7\n' });
  w.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  w.mergeableState = 'dirty';
  await w.run();
  w.push({ 'other.txt': 'late\n' });
  w.mergeableState = 'clean';
  w.plan({ newerBase: true, write: { 'value.txt': '2 7\n' } }, APPROVE);
  const job = await w.run(2);
  assert.equal(job.state, 'completed', job.message);
  assert.ok(w.calls()[2].prompt.includes('Merge commit'));
  assert.equal(w.git('show', 'main:value.txt'), '2 7');
  assert.equal(w.git('show', 'main:other.txt'), 'late');
});
inWorld('agents that share an allowance or the machine take turns', { ...basic, 'Tickets/Ready/DEM-4_b.md': ticket('DEM-4', 'Other') }, async w => {
  w.connect('devin', 'devin');
  w.config.maxLocalSessions = 1;
  w.action('assign', 'devin', PATH);
  w.action('assign', 'codex', 'Tickets/Ready/DEM-4_b.md');
  w.plan(FIX, FIX, APPROVE, APPROVE);
  await w.run(3);
  const spans = w.jobs().flatMap(j => j.sessions).map(s => [Date.parse(s.startedAt), Date.parse(s.finishedAt!)]).sort((a, b) => a[0] - b[0]);
  assert.ok(spans.length >= 4 && spans.every((s, i) => !i || s[0] >= spans[i - 1][1]), JSON.stringify(spans));
});
inWorld('the dashboard learns which agents each project has', basic, async w => {
  w.connect('devin', 'devin');
  await w.run();
  assert.deepEqual(readExecutorAgents(w.config.jobDirectory, 'Example/Demo'), ['codex', 'claude-code', 'devin']);
  assert.deepEqual(readExecutorAgents(w.config.jobDirectory, 'example/other'), []);
  // An assignment goes straight to the executor: nothing is published to the ticket, and the older Auto router never sees it.
  const store = new TicketActionStore(w.config.actionsRoot, undefined, undefined, r => readExecutorAgents(w.config.jobDirectory, r));
  const detail: any = { repository: 'example/demo', ticketPath: PATH, blobSha: 'a'.repeat(40) };
  assert.throws(() => store.request('assign', 'Demo', 't', detail, { requestId: randomUUID(), value: 'antigravity' }), /Unregistered/);
  const requestId = randomUUID(), saved = store.request('assign', 'Demo', 't', detail, { requestId, value: 'auto' });
  assert.deepEqual([saved.value, store.status(requestId)?.state], ['orchestrator', 'with-dispatcher']);
  assert.deepEqual(store.request('assign', 'Demo', 't', detail, { requestId, value: 'auto' }), saved);
  w.plan(FIX, APPROVE);
  const job = await w.run();
  assert.deepEqual([job.id, job.requestedAgent, job.state], [requestId, 'auto', 'completed']);
  assert.throws(() => store.request('assign', 'Other', 't', { ...detail, repository: 'example/other' }, { requestId: randomUUID(), value: 'codex' }), /Publisher not available/);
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

if (process.getuid?.() === 0 && fs.existsSync('/usr/bin/bwrap')) for (const kind of ['antigravity', 'devin'] as const) inWorld(kind + ' cannot write outside the workspace or during a review', basic, async w => {
  // Outside /tmp, which stays writable.
  const home = fs.mkdtempSync('/var/lib/ticket-executor-'), state = path.join(home, 'state');
  try {
    w.connect('agent', kind);
    fs.cpSync(w.bin, home, { recursive: true });
    fs.mkdirSync(path.join(state, 'program'), { recursive: true });
    for (const f of ['plan.json', 'calls.jsonl', 'permissions.txt']) { fs.rmSync(path.join(home, f), { force: true }); fs.symlinkSync(path.join(state, f), path.join(home, f)); }
    w.config.workRoot = path.join(home, 'work');
    fs.chmodSync(home, 0o711);
    for (const p of w.config.providers) Object.assign(p, { uid: 65534, gid: 65534 });
    Object.assign(w.config.providers[2], { home, executable: path.join(home, kind === 'devin' ? 'devin' : 'agy') });
    assert.throws(() => validateExecutorConfig(w.config, true), /needs confine/);
    w.config.providers[2].confine = { executable: '/usr/bin/bwrap', writable: [state], readOnly: [path.join(state, 'program')] };
    validateExecutorConfig(w.config, true);
    w.config.projects[0].providers = ['agent'];
    fs.writeFileSync(path.join(state, 'plan.json'), JSON.stringify([{ write: { 'value.txt': '3\n' }, sneak: path.join(home, 'outside.txt') }, { ...FIX, sneak: path.join(state, 'program/x') }, { ...APPROVE, sneak: 'value.txt' }]));
    cp.execFileSync('chown', ['-R', '-h', '65534:65534', home]);
    w.action('assign', 'agent', PATH);
    const job = await w.run();
    assert.equal(job.state, 'completed', job.message);
    assert.equal(fs.existsSync(path.join(home, 'outside.txt')), false);
    // Newer bubblewrap versions need to read each directory above the workspace.
    assert.equal(fs.statSync(w.config.workRoot).mode & 0o777, 0o755);
    const calls = fs.readFileSync(path.join(state, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c.sneaked), ['EROFS', 'EROFS', 'EROFS']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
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
test('Devin permission requests stay inside the workspace', () => {
  const allowed = (rule: unknown, access: 'write' | 'read-only' = 'write') => permits(rule, access, '/srv/work/a', '/var/lib/agent');
  for (const rule of ['Write(/srv/work/a)', 'Write(/srv/work/a/src/**)', 'Write(src/x)', 'Write(/tmp/x)', 'Exec(npm test)', 'Read(/usr/share/doc)']) assert.ok(allowed(rule), rule);
  for (const rule of ['Write(/srv/work/ab)', 'Write(/srv/work/a/../b)', 'Write(~/)', 'Write(~/.bashrc)', 'Write()', 'Write', 'Read(~/.local/share/devin)', 'Read(/var/lib)', 'mcp__x__y', undefined, '']) assert.ok(!allowed(rule), String(rule));
  assert.ok(!allowed('Exec(ls)', 'read-only'));
});
test('an ACP session refuses a wrong model and never widens permissions', () => {
  const turn: any = { provider: { kind: 'devin-cloud', home: '/h', sessionOptions: { devin_version: 'included' } }, access: 'write', cwd: '/w', prompt: 'p', repository: 'a/b' };
  const start = (options: any[]) => { const r = new AcpReader(turn); r.begin(); r.handle('{"id":1,"result":{"protocolVersion":1}}'); return { r, out: r.handle(JSON.stringify({ id: 2, result: { sessionId: 'big-cat', configOptions: options } })) }; };
  assert.match(String(start([]).r.error), /no repository choice/);
  assert.match(String(start([{ id: 'repos', currentValue: '', options: [{ value: 'a/other', name: 'a/other' }] }]).r.error), /cannot reach/);
  const { r, out } = start([{ id: 'repos', currentValue: '', options: [{ value: 'a/b', name: 'a/b' }] }, { id: 'devin_version', currentValue: 'costly' }]);
  assert.deepEqual(out[0].params, { sessionId: 'big-cat', configId: 'repos', value: 'a/b' });
  r.handle(JSON.stringify({ id: 3, result: { configOptions: [{ id: 'repos', currentValue: 'a/other' }] } }));
  assert.match(String(r.error), /did not accept repos/);
  const only = r.handle(JSON.stringify({ id: 'x', method: 'session/request_permission', params: { toolCall: { _meta: { 'cognition.ai/permissionRule': 'Write(/w/f)' } }, options: [{ optionId: 'all', kind: 'allow_always' }] } }));
  assert.deepEqual(only[0].result, { outcome: { outcome: 'cancelled' } });
});
test('a cloud turn ends when the work has settled and stops at paid overage', () => {
  const r = new AcpReader({ provider: { kind: 'devin-cloud', home: '/h' }, access: 'write', cwd: '/w', prompt: 'p', repository: 'a/b' } as any);
  r.begin();
  r.handle('{"id":1,"result":{"protocolVersion":1}}');
  r.handle('{"id":2,"result":{"sessionId":"devin-1","configOptions":[{"id":"repos","currentValue":"a/b","options":[{"value":"a/b"}]}]}}');
  const update = (u: object, meta?: object) => r.handle(JSON.stringify({ method: 'session/update', params: { sessionId: 'devin-1', update: u, _meta: meta } }));
  const status = (statusEnum: string) => update({ sessionUpdate: 'session_info_update', _meta: { 'cognition.ai/statusEnum': statusEnum } });
  status('working');
  r.handle('{"id":3,"result":{"stopReason":"end_turn"}}');
  assert.deepEqual([r.finished, r.settled], [true, false]);
  status('blocked');
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
  assert.deepEqual([r.settled, r.text, r.error], [true, 'OK', undefined]);
  update({ sessionUpdate: 'user_message_chunk' }, { 'cognition.ai/session': { 'cognition.ai/overageDollars': 0.5 } });
  assert.equal(r.limitReached, true);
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
