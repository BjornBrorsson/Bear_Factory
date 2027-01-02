import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { creative, human, secretLike, sensitive } from '../dashboard/jobIntake';
import { readPortfolioSnapshot } from '../dashboard/portfolioSnapshot';
import { TicketActionStore, TicketActionView } from '../dashboard/ticketActions';
import { credential, github, GitHubError, GitHubRequest } from '../dashboard/ticketPublisher';
import { publishExecutorAgents, publishTicketExecutions } from '../dashboard/ticketExecutions';
import { checkCapacity, LastReadings, rememberReadings } from './capacityGate';
import type { ExecutorConfig, ExecutorProject } from './config';
import { ACTIVE_STATES, isTerminal, JobSession, JobState, TicketJob, TicketJobStore } from './jobStore';
import { cloudPrompt, implementationPrompt, PromptInput, reviewPrompt } from './prompts';
import { finalJson, killGroup, processStart, runProviderSession, SessionProvider, SessionResult } from './providerSession';
import { COMPLETED, completeTicket, findTicket, FoundTicket, takenIds, unfinishedDependencies } from './ticketChange';
import { readStartRequests, removeStartRequest, StartRequest } from './startRequests';
import { JobWorkspace, RunAs, runCommand } from './workspace';

export interface ExecutorDependencies {
  freeBytes?: () => number;
  request?: GitHubRequest;
  /** Git remote for a repository. Replaced in tests. */
  remote?: (repository: string) => string;
  log?: (message: string) => void;
}
const HEARTBEAT_MS = 30000;
const MAX_SESSIONS = 20;
/** A full disk would also stop the job records, so local sessions stop starting before that. */
const MIN_FREE_BYTES = 700 * 2 ** 20;
const MAX_REVIEW_DIFF = 300000;
const WAIT_MINUTES = 10;
/** Dashboard agents served by the older one-file lane; taking them here would run a ticket twice. */
const OTHER_LANE = 'devin-cli';

/** Stops the current step and leaves the job in the given state. */
/** After this many cut-offs in a row the next one counts as a failed attempt. */
const MAX_CUT_OFFS = 3;
class Stop extends Error {
  constructor(readonly state: JobState, message: string, readonly retryMinutes?: number) { super(message); }
}
const message = (e: unknown): string => e instanceof Error ? e.message : String(e);

export class TicketExecutor {
  private readonly store: TicketJobStore;
  private readonly request: GitHubRequest;
  private readonly running = new Map<string, Promise<void>>();
  private readonly providerQueue = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private lock?: number;
  private localSessions = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly config: ExecutorConfig, private readonly dependencies: ExecutorDependencies = {}) {
    this.store = new TicketJobStore(config.jobDirectory);
    this.request = dependencies.request || github;
  }
  private log(text: string): void { this.dependencies.log?.(text); }

  /** Refreshes the summary read by the remote API. Called on every pass, so its age shows whether the executor is alive. */
  private publishSnapshot(): void {
    if (!this.config.executionSnapshotFile) return;
    try { publishTicketExecutions(this.config.jobDirectory, this.config.executionSnapshotFile); }
    catch (e) { this.log('The job summary cannot be written: ' + message(e)); }
  }
  /** Takes the executor lock and settles what an earlier run left behind. */
  public start(): void {
    this.store.initialize();
    fs.mkdirSync(this.config.workRoot, { recursive: true });
    fs.chmodSync(this.config.workRoot, 0o755); // Whatever the service's umask is, agents must reach their workspace.
    const file = path.join(this.config.jobDirectory, 'executor.lock');
    if (fs.existsSync(file)) {
      const [pid, started] = fs.readFileSync(file, 'utf8').trim().split(' ');
      if (Number(pid) > 0 && processStart(Number(pid)) === started && started) throw new Error('Another executor is running');
      fs.unlinkSync(file);
    }
    this.lock = fs.openSync(file, 'wx', 0o640);
    // The dashboard offers exactly the agents each project is configured for.
    publishExecutorAgents(this.config.jobDirectory, this.config.projects.map(p => ({ repository: p.repository, agents: p.providers })));
    fs.writeSync(this.lock, process.pid + ' ' + (processStart(process.pid) || ''));
    for (const job of this.store.list().jobs) {
      // Work from failed and blocked jobs stays available for inspection for two weeks.
      if (job.state === 'completed' || isTerminal(job) && Date.now() - Date.parse(job.updatedAt) > 14 * 24 * 3600000) fs.rmSync(path.join(this.config.workRoot, job.id), { recursive: true, force: true });
      let changed = false;
      for (const session of job.sessions.filter(s => s.state === 'running')) {
        if (session.pid && session.processStart && processStart(session.pid) === session.processStart) killGroup(session.pid);
        session.state = 'interrupted';
        session.finishedAt = session.lastSeenAt;
        changed = true;
      }
      if (ACTIVE_STATES.includes(job.state)) this.store.transition(job, 'interrupted', 'The executor restarted during this step. It will continue from the last saved step.');
      else if (changed) this.store.save(job);
    }
  }
  public async stop(): Promise<void> {
    this.abort.abort();
    await this.settle();
    this.publishSnapshot();
    if (this.lock !== undefined) {
      fs.closeSync(this.lock);
      fs.unlinkSync(path.join(this.config.jobDirectory, 'executor.lock'));
      this.lock = undefined;
    }
  }
  public async settle(): Promise<void> { while (this.running.size) await Promise.all([...this.running.values()]); }

  /** One pass: record new requests, then advance every job that can move. */
  public async tick(): Promise<void> {
    rememberReadings(this.config.capacityFile, this.readings);
    this.collectRequests();
    const { jobs, invalid } = this.store.list();
    if (invalid) this.log(invalid + ' job record(s) cannot be read');
    for (const job of jobs) {
      if (this.running.has(job.id)) continue;
      this.recordUsageAfter(job);
      if (isTerminal(job) || this.abort.signal.aborted) continue;
      if (job.notBefore && Date.parse(job.notBefore) > Date.now()) continue;
      if (job.state === 'needs-owner' && !job.prNumber) continue;
      const work = this.advance(job).catch(e => this.log('Job ' + job.id + ': ' + message(e))).finally(() => this.running.delete(job.id));
      this.running.set(job.id, work);
    }
    this.publishSnapshot();
  }

  // ---- Requests -----------------------------------------------------------

  private project(repository: string): ExecutorProject | undefined {
    return this.config.projects.find(p => p.repository.toLowerCase() === repository.toLowerCase());
  }
  private collectRequests(): void {
    let actions: TicketActionView[] = [];
    try { actions = new TicketActionStore(this.config.actionsRoot, undefined, this.config.directLane).all(); }
    catch (e) { this.log('Owner requests cannot be read: ' + message(e)); }
    let boards: ReturnType<typeof readPortfolioSnapshot> = [];
    try { boards = readPortfolioSnapshot(this.config.snapshotFile); }
    catch (e) { this.log('Portfolio snapshot cannot be read: ' + message(e)); }

    const key = (repository: string, ticketPath: string) => repository.toLowerCase() + '\0' + path.posix.basename(ticketPath);
    let starts: StartRequest[] = [];
    if (this.config.startRequests) {
      try { starts = readStartRequests(this.config.startRequests.directory, this.config.startRequests.uid); }
      catch (e) { this.log('Start requests cannot be read: ' + message(e)); }
    }
    const fromApi = new Set(starts.map(s => s.id));
    // The Auto router never sees these, so 'auto' means that the executor chooses.
    actions = [...actions, ...starts.map((s): TicketActionView => ({ id: s.id, project: '', repository: s.repository, ticketPath: s.ticketPath, blobSha: '', kind: 'assign', value: s.agent === 'auto' ? 'orchestrator' : s.agent, requestedAt: s.requestedAt, state: 'pending' }))]
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));

    const jobs = this.store.list().jobs;
    for (const s of starts) if (jobs.some(j => j.requestIds.includes(s.id))) removeStartRequest(this.config.startRequests!.directory, s.id);
    const cutoff = Date.parse(this.config.acceptAssignmentsAfter);
    const latest = new Map<string, TicketActionView>(), requestIds = new Map<string, string[]>(), comments = new Map<string, TicketActionView[]>();
    for (const a of actions) {
      const project = this.project(a.repository);
      if (!project || !a.ticketPath.startsWith(project.ticketRoot + '/') || Date.parse(a.requestedAt) <= cutoff) continue;
      const ticketKey = key(a.repository, a.ticketPath);
      if (a.kind === 'assign') {
        latest.set(ticketKey, a); // Sorted by time, so the newest wins and settles the earlier ones.
        requestIds.set(ticketKey, [...requestIds.get(ticketKey) || [], a.id]);
      }
      else comments.set(ticketKey, [...comments.get(ticketKey) || [], a]);
    }
    for (const job of jobs) if (!isTerminal(job)) this.applyComments(job, comments.get(key(job.repository, job.ticketPath)) || []);
    for (const [ticketKey, a] of latest) {
      if (jobs.some(j => j.requestIds.includes(a.id)) || !this.takes(a)) continue;
      const project = this.project(a.repository)!;
      const open = jobs.find(j => !isTerminal(j) && key(j.repository, j.ticketPath) === ticketKey);
      if (open) { this.reassign(open, a, requestIds.get(ticketKey)!); continue; }
      const last = jobs.filter(j => key(j.repository, j.ticketPath) === ticketKey).pop();
      if (last && this.hasWork(last)) {
        const notes = (comments.get(ticketKey) || []).filter(c => c.requestedAt > last.updatedAt && !last.requestIds.includes(c.id));
        if (this.store.reopen(last, [...requestIds.get(ticketKey)!, ...notes.map(c => c.id)], a.value === 'orchestrator' ? 'auto' : a.value, notes.map(c => c.value))) continue;
      }
      const row = boards.find(b => b.repository?.toLowerCase() === a.repository.toLowerCase())?.tickets?.find(t => key(a.repository, t.ticketPath) === ticketKey);
      const base = path.posix.basename(a.ticketPath, '.md');
      this.store.create({
        id: a.id, source: fromApi.has(a.id) ? 'api' : 'assignment', project: project.name, repository: project.repository, ticketId: row?.id || base,
        ticketPath: a.ticketPath, title: row?.title || base, requestedAgent: a.value === 'orchestrator' ? 'auto' : a.value
      }, requestIds.get(ticketKey));
    }
    for (const project of this.config.projects.filter(p => p.autoStart)) {
      const board = boards.find(b => b.repository?.toLowerCase() === project.repository.toLowerCase());
      if (!board || !(Date.now() - Date.parse(board.asOf) < 60 * 60000)) continue;
      const ready = new Set(board.ready.map(t => path.posix.basename(t.ticketPath)));
      for (const t of board.tickets || []) {
        const ticketKey = key(project.repository, t.ticketPath);
        // One automatic try per ticket. After that, only an explicit assignment starts it again.
        if (!ready.has(path.posix.basename(t.ticketPath)) || latest.has(ticketKey) || jobs.some(j => key(j.repository, j.ticketPath) === ticketKey)) continue;
        this.store.create({
          id: randomUUID(), source: 'ready-queue', project: project.name, repository: project.repository, ticketId: t.id,
          // Snapshot paths are relative to the ticket root.
          ticketPath: project.ticketRoot + '/' + t.ticketPath, title: t.title, requestedAgent: 'auto'
        });
      }
    }
  }
  /**
   * Whether an ended job still holds work that is worth continuing. A job that the executor's own checks
   * blocked after a session has no feedback left and stays closed, so what they refused is not picked up again.
   */
  private hasWork(job: TicketJob): boolean {
    if (job.state !== 'failed' && !(job.state === 'blocked' && job.feedback) || job.sessions.length > MAX_SESSIONS / 2 || !fs.existsSync(path.join(this.config.workRoot, job.id, 'git'))) return false;
    const last = [...job.sessions].reverse().find(s => s.role === 'implementation');
    return !!job.headSha || !!job.workTree && !!last && last.state !== 'failed';
  }
  private takes(a: TicketActionView): boolean {
    if (a.blockedReason || a.value === OTHER_LANE || a.route?.agent === OTHER_LANE) return false;
    return a.value !== 'auto' || !!a.route || this.config.claimUnroutedAuto === true;
  }
  private reassign(job: TicketJob, a: TicketActionView, requestIds: string[]): void {
    if (this.running.has(job.id)) return; // Applied when the current step ends.
    job.requestIds = [...new Set([...job.requestIds, ...requestIds])];
    job.requestedAgent = a.value === 'orchestrator' ? 'auto' : a.value;
    delete job.recommendedProvider;
    delete job.notBefore;
    // A new agent does not answer an open question or restart a pull request that waits for its checks.
    if (job.state === 'paused' || job.state === 'interrupted' || job.state === 'queued') this.store.transition(job, 'queued', 'Reassigned to ' + job.requestedAgent + '.');
    else { job.events.push({ at: new Date().toISOString(), text: 'Reassigned to ' + job.requestedAgent + '.' }); this.store.save(job); }
  }
  private applyComments(job: TicketJob, comments: TicketActionView[]): void {
    if (job.state !== 'needs-owner' || !job.askedAt || this.running.has(job.id)) return;
    const answers = comments.filter(c => c.requestedAt >= job.askedAt! && !job.requestIds.includes(c.id));
    if (!answers.length) return;
    job.requestIds.push(...answers.map(c => c.id));
    job.feedback = 'The owner answered:\n' + answers.map(c => c.value).join('\n\n');
    job.ownerCleared = true;
    job.next = 'implement';
    job.attempts = 0;
    delete job.question;
    delete job.askedAt;
    delete job.notBefore;
    this.store.transition(job, 'queued', 'The owner answered. Work continues.');
  }

  // ---- One job ------------------------------------------------------------

  private async advance(job: TicketJob): Promise<void> {
    const project = this.project(job.repository);
    try {
      if (!project) throw new Stop('blocked', 'The project is no longer configured for the executor.');
      const token = credential({ name: project.name, repository: project.repository, credentialFile: project.credentialFile });
      const query = (method: string, suffix: string, body?: unknown) => this.request(project.repository, token, method, suffix, body);
      const info = await query('GET', '');
      if (info.id !== project.repositoryId || String(info.full_name).toLowerCase() !== project.repository.toLowerCase()) throw new Stop('blocked', 'The repository is not the one this project was configured for.');
      if (info.private !== true && !project.allowPublicRepository) throw new Stop('blocked', 'The repository is public and the project does not allow public work.');
      if (typeof info.default_branch !== 'string' || !/^[\w./-]+$/.test(info.default_branch)) throw new Error('Unexpected default branch');
      job.baseBranch = info.default_branch;
      const workspace = new JobWorkspace(path.join(this.config.workRoot, job.id),
        this.dependencies.remote?.(project.repository) || 'https://github.com/' + project.repository + '.git', token,
        this.config.commitAuthor || { name: 'Factory executor', email: 'factory-executor@localhost' });
      const run = new JobRun(job, project, workspace, query);
      const waiting = job.state === 'needs-owner';
      while (!waiting && !isTerminal(job) && job.next !== 'ci') {
        if (this.abort.signal.aborted) throw new Stop('interrupted', 'The executor stopped. It will continue from the last saved step.');
        if (job.next === 'implement') await this.implement(run);
        else if (job.next === 'verify') await this.verify(run);
        else if (job.next === 'review') await this.review(run);
        else await this.publish(run);
      }
      if (!isTerminal(job)) await this.followPullRequest(run);
      this.tidy(run);
    } catch (e) {
      if (e instanceof Stop) {
        job.errors = 0;
        if (e.retryMinutes) job.notBefore = new Date(Date.now() + e.retryMinutes * 60000).toISOString();
        else delete job.notBefore;
        if (e.state === 'needs-owner') { job.question = e.message; job.askedAt = new Date().toISOString(); }
        // A repeated wait is not news; keep the history readable.
        if (job.state === e.state && job.message === e.message) this.store.save(job);
        else this.store.transition(job, e.state, e.message);
      } else {
        // Network trouble and unexpected local errors are retried a few times, then reported as a failure.
        // A used-up request limit ends by itself, so waiting for that is not an error of the job.
        const limited = e instanceof GitHubError ? e.retryAt : undefined;
        if (!limited) job.errors = (job.errors || 0) + 1;
        const wait = Math.min(job.state === 'needs-owner' ? 10 : 60, 2 ** (job.errors || 0)) * 60000;
        job.notBefore = new Date(limited ? limited + 10000 : Date.now() + wait).toISOString();
        if (limited && job.state !== 'needs-owner') {
          this.store.transition(job, 'paused', 'The GitHub request limit is used up for now. It will be tried again.');
          return;
        }
        const text = limited ? 'The GitHub request limit is used up for now.' : e instanceof GitHubError ? 'GitHub answered with status ' + e.status + '.' : message(e);
        // A question to the owner stays open while GitHub is unreachable.
        if (job.state === 'needs-owner') { this.log('Job ' + job.id + ': ' + text); this.store.save(job); }
        else this.store.transition(job, job.errors! >= 6 ? 'failed' : 'paused', text + (job.errors! >= 6 ? ' It did not recover after several tries.' : ' It will be tried again.'));
      }
    }
    if (job.state === 'completed') new JobWorkspace(path.join(this.config.workRoot, job.id), '', undefined, { name: '', email: '' }).remove();
  }

  private tidy(run: JobRun): void {
    if (run.job.state !== 'completed' || !run.job.cloudBranch) return;
    try { run.workspace.removeCloudBranches(run.job.branch); }
    catch (e) { this.log('Job ' + run.job.id + ': its cloud branches remain: ' + message(e)); }
  }
  private loadTicket(run: JobRun, sha: string): { found: FoundTicket; files: string[]; prompt: PromptInput } {
    const { job, project, workspace } = run;
    const files = workspace.list(sha, project.ticketRoot).filter(f => f.endsWith('.md'));
    const found = findTicket(files, project.ticketRoot, job.ticketPath, f => workspace.read(sha, f));
    if (!found) throw new Stop('blocked', 'The ticket is not on the default branch, or several files share its name.');
    if (Buffer.byteLength(found.markdown) > 60000) throw new Stop('blocked', 'The ticket is too large to hand to an agent.');
    const context = project.contextFile ? fs.readFileSync(project.contextFile, 'utf8').slice(0, 20000) : undefined;
    return { found, files, prompt: { project: project.name, ticketPath: found.path, ticket: found.ticket, markdown: found.markdown, context, feedback: job.feedback } };
  }
  /** Decides before any usage is spent whether this ticket is routine work. */
  private triage(run: JobRun, found: FoundTicket, files: string[]): void {
    const { job, project } = run, t = found.ticket;
    job.ticketPath = found.path;
    job.ticketId = t.id;
    job.title = t.title;
    if (COMPLETED.test(found.column) || /^(?:completed?|done)$/i.test(t.status)) throw new Stop('blocked', 'The ticket is already completed on the default branch.');
    const waiting = unfinishedDependencies(t.dependsOn, files, project.ticketRoot);
    if (waiting.length) throw new Stop('paused', 'Waiting for ' + waiting.join(', ') + '.', WAIT_MINUTES);
    if (secretLike(found.markdown)) throw new Stop('blocked', 'The ticket appears to contain a secret. Remove and revoke it, then assign the ticket again.');
    const outstanding = [t.title, ...t.acceptanceCriteria.filter(c => !c.done).map(c => c.text)].join('\n');
    const authorization = sensitive.test([outstanding, t.summary, t.description].join('\n'));
    if (authorization || human.test(outstanding) || creative.test(outstanding)) job.ownerReviewReason = authorization ? 'The ticket touches production, spending or credentials.' : 'The ticket includes a visual or product decision.';
    if (authorization && !job.ownerCleared) throw new Stop('needs-owner', 'This ticket mentions production, spending or credentials. Should an agent prepare the change? It would stop at a pull request.');
  }

  // ---- Sessions -----------------------------------------------------------

  private candidates(project: ExecutorProject): SessionProvider[] { return project.providers.map(id => this.config.providers.find(p => p.id === id)!); }
  private readonly readings: LastReadings = new Map();
  private capacity(p: SessionProvider) { return checkCapacity(this.config.capacityFile, p, this.config.capacityMaxAgeMinutes ?? 30, Date.now(), this.readings); }

  /** Work of the last local session that is only in the work tree. A failed session's work is not continued. */
  private unsaved(job: TicketJob): boolean {
    const last = [...job.sessions].reverse().find(s => s.role === 'implementation');
    return !!job.workTree && !job.mergeParent && !!last && last.state !== 'failed' && (job.unsaved ?? last.state === 'interrupted')
      && fs.existsSync(path.join(this.config.workRoot, job.id, 'work'));
  }
  private implementer(job: TicketJob, project: ExecutorProject): SessionProvider {
    const all = this.candidates(project), chosen = job.requestedAgent === 'auto' ? undefined : all.find(p => p.id === job.requestedAgent);
    const available = (except?: string) => all.find(p => p.id !== except && this.capacity(p).allowed);
    delete job.recommendedProvider;
    const pause = (why: string, except?: string): never => {
      const other = available(except);
      job.recommendedProvider = other?.id;
      throw new Stop('paused', why + (other ? ' ' + other.id + ' has included usage left; assign the ticket to it to continue.' : ' No other approved agent has included usage left.'), WAIT_MINUTES);
    };
    if (job.requestedAgent !== 'auto') {
      if (!chosen) return pause(job.requestedAgent + ' is not connected to the executor for this project.');
      const check = this.capacity(chosen);
      return check.allowed ? chosen : pause(chosen.id + ' is paused: ' + check.reason, chosen.id);
    }
    const current = all.find(p => p.id === job.provider);
    if (current && this.capacity(current).allowed) return current;
    // A cloud agent cannot see files that are only here.
    const next = this.unsaved(job) ? all.find(p => p.kind !== 'devin-cloud' && this.capacity(p).allowed) : available();
    return next || pause('No approved agent has confirmed included usage. ' + all.map(p => p.id + ': ' + this.capacity(p).reason).join(' '));
  }
  /** A different provider reviews when one is available; otherwise a new session of the same one. */
  private reviewer(job: TicketJob, project: ExecutorProject): SessionProvider {
    const all = this.candidates(project).filter(p => p.kind !== 'devin-cloud'), order = [...all.filter(p => p.id !== job.provider), ...all.filter(p => p.id === job.provider)];
    const found = order.find(p => this.capacity(p).allowed);
    if (!found) throw new Stop('paused', 'The change is ready for review, but no approved agent has confirmed included usage.', WAIT_MINUTES);
    return found;
  }
  private async session(job: TicketJob, provider: SessionProvider, role: JobSession['role'], cwd: string, prompt: string, resume?: string): Promise<{ result: SessionResult; record: JobSession }> {
    if (job.sessions.length >= MAX_SESSIONS) throw new Stop('failed', 'The job reached its limit of ' + MAX_SESSIONS + ' sessions.');
    // One session per allowance at a time, so two jobs cannot both spend the last of an allowance.
    const previous = this.providerQueue.get(provider.capacityName) || Promise.resolve();
    let release!: () => void;
    const slot = new Promise<void>(r => { release = r; });
    this.providerQueue.set(provider.capacityName, previous.then(() => slot));
    await previous;
    const local = provider.kind !== 'devin-cloud';
    if (local) await this.takeSlot(role === 'review');
    try {
      if (this.abort.signal.aborted) throw new Stop('interrupted', 'The executor stopped. It will continue from the last saved step.');
      if (local && this.freeBytes() < MIN_FREE_BYTES) throw new Stop('paused', 'The disk is almost full, so no new session starts. Less than ' + MIN_FREE_BYTES / 2 ** 20 + ' MB is free.', WAIT_MINUTES);
      const usageBefore = this.capacity(provider);
      if (!usageBefore.allowed) throw new Stop('paused', provider.id + ' is paused: ' + usageBefore.reason, WAIT_MINUTES);
      const now = new Date().toISOString();
      const record: JobSession = { role, provider: provider.id, model: provider.model, sessionId: null, state: 'running', startedAt: now, lastSeenAt: now, usageBefore };
      job.sessions.push(record);
      this.store.transition(job, role === 'review' ? 'reviewing' : 'implementing', provider.id + (role === 'review' ? ' is reviewing the change.' : ' is working on the ticket.'));
      let saved = Date.now();
      const beat = () => { record.lastSeenAt = new Date().toISOString(); saved = Date.now(); this.store.save(job); };
      const timer = setInterval(beat, HEARTBEAT_MS);
      let result: SessionResult;
      try {
        result = await runProviderSession({ provider, cwd, prompt, access: role === 'review' ? 'read-only' : 'write', resumeSessionId: resume, repository: job.repository },
          pid => { record.pid = pid; record.processStart = processStart(pid); this.store.save(job); },
          progress => {
            const first = !record.sessionId && !!progress.sessionId;
            Object.assign(record, progress);
            if (first || Date.now() - saved > 2000) beat();
          }, this.abort.signal);
      } finally { clearInterval(timer); }
      record.finishedAt = record.lastSeenAt = new Date().toISOString();
      record.sessionId = result.sessionId;
      record.lastMessage = result.text.slice(0, 4000) || undefined;
      record.usage = result.usage;
      record.error = result.error;
      job.cutOffs = result.cutOff ? (job.cutOffs || 0) + 1 : 0;
      // An interrupted session is resumed; a failed one is replaced by a new session.
      const again = result.cutOff && job.cutOffs <= MAX_CUT_OFFS;
      record.state = result.ok ? 'completed' : this.abort.signal.aborted || result.limitReached || again ? 'interrupted' : 'failed';
      this.store.save(job);
      if (this.abort.signal.aborted) throw new Stop('interrupted', 'The executor stopped. It will continue from the last saved step.');
      if (result.limitReached) throw new Stop('paused', provider.id + ' reached its included usage limit during the session.', WAIT_MINUTES * 3);
      if (again) throw new Stop('interrupted', 'The session was cut off: ' + result.error + ' It will be tried again.', job.cutOffs * 2);
      return { result, record };
    } finally { if (local) this.freeSlot(); release(); }
  }
  private freeBytes(): number {
    if (this.dependencies.freeBytes) return this.dependencies.freeBytes();
    const s = fs.statfsSync(this.config.workRoot);
    return s.bavail * s.bsize;
  }
  /** Reviews go first, so that finished work reaches its pull request before new work starts. */
  private async takeSlot(first: boolean): Promise<void> {
    if (this.localSessions < (this.config.maxLocalSessions ?? 2)) { this.localSessions++; return; }
    await new Promise<void>(resolve => { if (first) this.waiting.unshift(resolve); else this.waiting.push(resolve); }); // The slot is handed over, not freed.
  }
  private freeSlot(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.localSessions--;
  }
  /** The snapshot refreshes on its own schedule; only a reading taken after the session counts. */
  private recordUsageAfter(job: TicketJob): void {
    let changed = false;
    for (const s of job.sessions) {
      if (!s.finishedAt || s.usageAfter || Date.now() - Date.parse(s.finishedAt) > 24 * 3600000) continue;
      const provider = this.config.providers.find(p => p.id === s.provider);
      const check = provider && this.capacity(provider);
      if (check?.observedAt && Date.parse(check.observedAt) >= Date.parse(s.finishedAt)) { s.usageAfter = check; changed = true; }
    }
    if (changed) this.store.save(job);
  }

  // ---- Steps --------------------------------------------------------------

  private async implement(run: JobRun): Promise<void> {
    const { job, project, workspace } = run;
    const latest = workspace.fetchBase(job.baseBranch!);
    // Work in progress stays on the base it started from; the merge step brings in newer commits.
    const base = job.mergeParent || (job.headSha ? job.baseSha! : latest);
    const { found, files, prompt } = this.loadTicket(run, base);
    if (!job.headSha) this.triage(run, found, files);
    job.baseSha = base;
    if (job.mergeParent) {
      const conflicts = workspace.mergeBase(job.headSha!, job.mergeParent, project.ticketRoot, this.config.providers.find(p => p.id === job.provider)!);
      if (!conflicts.length) { this.commit(run, found, files, job.mergeSummary || 'Merged the default branch.', []); return; }
    }
    const maxAttempts = this.config.maxAttempts ?? 3;
    if (job.attempts >= maxAttempts) throw new Stop('failed', 'The ticket was not finished after ' + maxAttempts + ' attempts. ' + (job.feedback || '').slice(0, 500));
    const provider = this.implementer(job, project);
    job.provider = provider.id;
    const owner: RunAs = provider;
    const previous = [...job.sessions].reverse().find(s => s.role === 'implementation');
    const resume = previous?.provider === provider.id && previous.sessionId && previous.state !== 'failed' ? previous.sessionId : undefined;
    const cloud = provider.kind === 'devin-cloud';
    const keep = !cloud && !!resume && job.workTree === provider.id && fs.existsSync(workspace.tree('work'));
    const takeOver = !cloud && !keep && this.unsaved(job);
    let conflicts: string[] = [];
    if (job.mergeParent) {
      conflicts = workspace.mergeBase(job.headSha!, job.mergeParent, project.ticketRoot, owner);
      prompt.feedback = 'The default branch changed the same code. Resolve the conflict markers in these files, keeping both intentions:\n' + conflicts.join('\n') + (job.feedback ? '\n\n' + job.feedback : '');
    } else if (!keep && !cloud) {
      const tree = takeOver ? workspace.tree('work') : workspace.materialize(job.headSha || base, 'work', owner);
      if (takeOver) {
        workspace.handOver(tree, owner);
        prompt.feedback = 'Another agent left unfinished, unreviewed work in the current directory. Check it against the ticket and complete it.' + (job.feedback ? '\n\n' + job.feedback : '');
      }
      await this.commands(job, project, 'setup', tree, owner);
    }
    if (cloud && !job.headSha) {
      if (!job.cloudFrom) job.adopted = this.leftWork(job, workspace, base);
      if (job.adopted && !resume) prompt.feedback = 'An earlier session left unfinished, unreviewed work on the branch. Check it against the ticket and complete it. If nothing is missing, push nothing and describe the whole change in your summary.' + (job.feedback ? '\n\n' + job.feedback : '');
    }
    let text = implementationPrompt(prompt, !!resume);
    if (cloud) {
      const from = job.headSha || job.cloudFrom && resume && job.cloudFrom || job.adopted || base;
      // A resumed session keeps its branch until the executor has taken the work over into a commit.
      if (!resume || !job.cloudBranch || job.cloudFrom !== from) {
        job.cloudBranch = job.branch + '-cloud-' + (job.sessions.length + 1);
        job.cloudFrom = from;
        workspace.push(from, job.cloudBranch);
      }
      workspace.empty(owner);
      text = cloudPrompt(prompt, { repository: project.repository, branch: job.cloudBranch, from, baseBranch: job.baseBranch!, merge: job.mergeParent }, !!resume);
    }
    job.workTree = cloud ? undefined : provider.id;
    job.unsaved = !cloud;
    const { result, record } = await this.session(job, provider, 'implementation', workspace.tree('work'), text, resume);
    job.attempts++;
    if (!result.ok) {
      this.store.transition(job, 'interrupted', 'The session failed: ' + result.error);
      if (job.attempts >= maxAttempts) throw new Stop('failed', 'The session failed: ' + result.error);
      return; // The next attempt starts a new session in a fresh workspace.
    }
    const answer = finalJson(result.text) || {};
    const summary = typeof answer.summary === 'string' && answer.summary.trim() ? answer.summary.trim().slice(0, 2000) : result.text.trim().slice(0, 500);
    if (answer.status === 'needs-owner') throw new Stop('needs-owner', (typeof answer.question === 'string' && answer.question.trim() || summary || 'The agent needs a decision.').slice(0, 1000));
    if (answer.status === 'blocked') {
      job.feedback = job.feedback || 'Complete the ticket.'; // Kept only when the agent itself stopped; hasWork relies on it.
      throw new Stop('blocked', summary || 'The agent could not do the work.');
    }
    delete job.feedback;
    record.lastMessage = summary;
    if (cloud && !this.takeCloudWork(run)) return;
    // The cloud session may have brought in a newer default branch, and with it a newer ticket.
    const current = cloud ? this.loadTicket(run, job.baseSha!) : { found, files };
    this.commit(run, current.found, current.files, summary, conflicts);
  }
  /** A cloud session can outlive its job. What it pushed afterwards is the start of the next job for the ticket. */
  private leftWork(job: TicketJob, workspace: JobWorkspace, base: string): string | undefined {
    const same = (j: TicketJob) => j.repository.toLowerCase() === job.repository.toLowerCase() && path.posix.basename(j.ticketPath) === path.posix.basename(job.ticketPath);
    for (const j of this.store.list().jobs.reverse()) {
      if (j.id === job.id || j.state !== 'failed' || !j.cloudBranch || j.headSha || !same(j)) continue;
      const tip = workspace.latestCloudWork(j.branch, base);
      if (tip) return tip;
    }
    return undefined;
  }
  /** Copies the pushed branch into the work tree. Everything after this is the same as for a local session. */
  private takeCloudWork(run: JobRun): boolean {
    const { job, workspace } = run, from = job.cloudFrom!, tip = workspace.fetchCloud(job.cloudBranch!);
    const again = (why: string) => { job.feedback = why; this.store.save(job); return false; };
    // After a rejected review only the summary, and with it the work log, may need a correction. Adopted work may be complete.
    const summaryOnly = tip === from && [job.headSha, job.adopted].includes(from) && !job.mergeParent;
    if (tip === from && !summaryOnly) return again('Nothing was pushed to ' + job.cloudBranch + '. Commit your work and push it to that branch.');
    if (!workspace.contains(tip, from)) return again('The branch ' + job.cloudBranch + ' no longer contains commit ' + from + '. Put your work on top of that commit and push without force.');
    if (job.mergeParent && !workspace.contains(tip, job.mergeParent)) return again('The branch ' + job.cloudBranch + ' does not contain commit ' + job.mergeParent + '. Merge it and push again.');
    const base = workspace.mergeBaseOf(workspace.fetchBase(job.baseBranch!), tip);
    if (base !== job.baseSha && job.headSha) job.mergeParent = base;
    job.baseSha = base;
    workspace.materialize(tip, 'work', {} as RunAs);
    return true;
  }
  private commit(run: JobRun, found: FoundTicket, files: string[], summary: string, conflicts: string[]): void {
    const { job, project, workspace } = run, base = job.baseSha!;
    const ticket = completeTicket(found, files, project.ticketRoot, job.provider!, secretLike(summary) ? '' : summary, new Date().toISOString().slice(0, 10));
    const parents = [job.headSha || base, ...(job.mergeParent ? [job.mergeParent] : [])];
    const made = workspace.commit({ base, parents, ticketRoot: project.ticketRoot, ticket, message: found.ticket.id + ': ' + found.ticket.title + '\n\nFactory-Job: ' + job.id + '\n' });
    if (!made.sha) {
      job.feedback = 'No project file was changed. Make the change the ticket asks for, or explain why it is blocked.';
      this.store.save(job);
      return;
    }
    if (conflicts.length && workspace.hasConflictMarkers(made.sha, conflicts)) {
      job.feedback = 'Conflict markers were left in the files.';
      this.store.save(job);
      return;
    }
    if (made.files.some(f => f.toLowerCase().startsWith('.github/')) && !project.allowWorkflowChanges) throw new Stop('blocked', 'The change edits files in .github, which this project does not allow agents to do.');
    const tickets = workspace.newTickets(base, made.sha, project.ticketRoot), taken = takenIds(tickets, workspace.list(base, project.ticketRoot));
    if (taken.length) {
      job.feedback = 'New ticket files use IDs that other tickets already have: ' + taken.join(', ') + '. Choose free IDs.';
      this.store.save(job);
      return;
    }
    // Merging such a change could start the new tickets without anyone having asked for them.
    if (tickets.length && project.autoStart) job.ownerReviewReason ||= 'The change adds new tickets.';
    const added = [...workspace.diff(base, made.sha, project.ticketRoot).split('\n').filter(l => l.startsWith('+')), ...tickets.map(f => workspace.read(made.sha, f))].join('\n');
    if (secretLike(added)) throw new Stop('blocked', 'The change appears to contain a secret. Nothing was pushed.');
    job.headSha = made.sha;
    job.unsaved = false;
    job.mergeSummary = summary;
    delete job.mergeParent;
    delete job.verification;
    job.next = 'verify';
    this.store.save(job);
  }
  /** Runs commands in order and reports the first failure. */
  private async commands(job: TicketJob, project: ExecutorProject, kind: 'setup' | 'verify', cwd: string, as: RunAs): Promise<{ command: string; exitCode: number; output: string }[]> {
    const results = [];
    for (const argv of project[kind] || []) {
      const beat = setInterval(() => this.store.save(job), HEARTBEAT_MS);
      const r = await runCommand(argv, cwd, as, project.commandTimeoutMinutes ?? 30, this.abort.signal).finally(() => clearInterval(beat));
      if (this.abort.signal.aborted) throw new Stop('interrupted', 'The executor stopped. It will continue from the last saved step.');
      results.push({ command: argv.join(' '), ...r });
      if (r.exitCode !== 0) {
        if (kind === 'setup') throw new Error('Setup command failed: ' + argv.join(' ') + '. ' + r.output.slice(-400));
        break;
      }
    }
    return results;
  }
  private async verify(run: JobRun): Promise<void> {
    const { job, project, workspace } = run;
    if (project.verify?.length) {
      this.store.transition(job, 'verifying', 'Running the project checks on a clean checkout.');
      const as = this.config.commandRunner || this.config.providers.find(p => p.id === job.provider)!;
      const tree = workspace.materialize(job.headSha!, 'verify', as);
      await this.commands(job, project, 'setup', tree, as);
      const results = await this.commands(job, project, 'verify', tree, as), failed = results.find(r => r.exitCode !== 0);
      job.verification = { passed: !failed, headSha: job.headSha!, checkedAt: new Date().toISOString(), commands: results.map(r => ({ command: r.command, exitCode: r.exitCode })) };
      if (failed) {
        job.feedback = 'This check failed with exit code ' + failed.exitCode + ': ' + failed.command + '\n\n' + failed.output.slice(-8000);
        job.next = 'implement';
        this.store.save(job);
        return;
      }
    }
    // A clean merge of the default branch does not change what was reviewed.
    const patchId = workspace.patchId(job.baseSha!, job.headSha!, project.ticketRoot);
    if (job.review?.approved && job.review.patchId === patchId) { job.review.headSha = job.headSha!; job.next = 'publish'; }
    else job.next = 'review';
    this.store.save(job);
  }
  private async review(run: JobRun): Promise<void> {
    const { job, project, workspace } = run;
    const provider = this.reviewer(job, project), { prompt } = this.loadTicket(run, job.baseSha!);
    const diff = workspace.diff(job.baseSha!, job.headSha!);
    if (diff.length > MAX_REVIEW_DIFF) throw new Stop('blocked', 'The change is too large for a reliable review. Split the ticket.');
    const tree = workspace.materialize(job.headSha!, 'review', provider);
    const { result, record } = await this.session(job, provider, 'review', tree, reviewPrompt(prompt, diff));
    const verdict = result.ok ? finalJson(result.text) : undefined;
    if (typeof verdict?.approved !== 'boolean') {
      job.reviewFailures = (job.reviewFailures || 0) + 1;
      this.store.transition(job, 'interrupted', 'The review gave no verdict: ' + (result.error || 'the answer could not be read.'));
      if (job.reviewFailures >= 3) throw new Stop('failed', 'Three reviews ended without a verdict.');
      return;
    }
    const findings = (Array.isArray(verdict.findings) ? verdict.findings : []).filter((f: unknown) => typeof f === 'string').slice(0, 30).map((f: string) => f.slice(0, 1000));
    job.review = {
      approved: verdict.approved, headSha: job.headSha!, checkedAt: new Date().toISOString(), sessionId: record.sessionId!,
      patchId: workspace.patchId(job.baseSha!, job.headSha!, project.ticketRoot), findings
    };
    if (verdict.approved) job.next = 'publish';
    else { job.feedback = 'The independent review found these problems:\n- ' + (findings.join('\n- ') || 'No details were given.'); job.next = 'implement'; }
    this.store.save(job);
  }
  private async publish(run: JobRun): Promise<void> {
    const { job, project, workspace, query } = run;
    if (!job.review?.approved || job.review.headSha !== job.headSha) throw new Stop('failed', 'The change was not reviewed in its current form.');
    if (project.verify?.length && (!job.verification?.passed || job.verification.headSha !== job.headSha)) throw new Stop('failed', 'The change was not tested in its current form.');
    workspace.push(job.headSha!, job.branch);
    const owner = project.repository.split('/')[0];
    const existing = await query('GET', '/pulls?state=all&head=' + encodeURIComponent(owner + ':' + job.branch));
    const pr = existing.find((p: any) => p.head?.ref === job.branch) || await query('POST', '/pulls', { title: job.ticketId + ': ' + job.title, head: job.branch, base: job.baseBranch, body: this.pullRequestBody(job) });
    if (!Number.isSafeInteger(pr.number)) throw new Error('GitHub did not return a pull request number');
    job.prNumber = pr.number;
    job.prUrl = 'https://github.com/' + project.repository + '/pull/' + pr.number;
    job.ciSince = new Date().toISOString();
    job.next = 'ci';
    job.errors = 0;
    this.store.transition(job, 'awaiting-ci', 'Pull request ' + pr.number + ' is open.');
  }
  private pullRequestBody(job: TicketJob): string {
    const session = (role: JobSession['role']) => [...job.sessions].reverse().find(s => s.role === role && s.state === 'completed');
    const implementation = session('implementation'), review = session('review');
    return [
      job.mergeSummary && !secretLike(job.mergeSummary) ? job.mergeSummary : '', '',
      'Ticket: `' + job.ticketPath + '`', 'Factory job: `' + job.id + '`',
      implementation ? 'Implementation: ' + implementation.provider + ', session `' + implementation.sessionId + '`' : '',
      review ? 'Independent review: ' + review.provider + ', session `' + review.sessionId + '`, approved' : '',
      job.verification ? 'Checks run: ' + job.verification.commands.map(c => '`' + c.command + '` (exit ' + c.exitCode + ')').join(', ') : 'Checks run: none locally; this project relies on GitHub checks.',
      job.ownerReviewReason ? '\nOwner review: ' + job.ownerReviewReason : ''
    ].join('\n');
  }

  // ---- Pull request -------------------------------------------------------

  private async followPullRequest(run: JobRun): Promise<void> {
    const { job, project, workspace, query } = run;
    const pr = await query('GET', '/pulls/' + job.prNumber);
    if (pr.merged === true) {
      job.mergeSha = pr.merge_commit_sha;
      delete job.question;
      this.store.transition(job, 'completed', 'Pull request ' + job.prNumber + ' is merged.');
      return;
    }
    if (pr.state === 'closed') throw new Stop('blocked', 'Pull request ' + job.prNumber + ' was closed without merging.');
    if (job.state === 'needs-owner') { job.errors = 0; job.notBefore = new Date(Date.now() + 5 * 60000).toISOString(); this.store.save(job); return; }
    if (pr.head?.sha !== job.headSha) throw new Stop('needs-owner', 'Somebody else changed the pull request branch. Please review and merge it.');

    const waitedTooLong = Date.now() - Date.parse(job.ciSince!) > (project.ciTimeoutMinutes ?? 120) * 60000;
    const wait = (why: string): never => {
      if (waitedTooLong) throw new Stop('needs-owner', why + ' This has taken longer than the project allows. Please look at the pull request.');
      throw new Stop('awaiting-ci', why, 1);
    };
    const checks = await this.checks(project, job.headSha!, query);
    if (checks.failed.length) {
      job.feedback = 'GitHub checks failed on the pull request:\n' + checks.failed.join('\n');
      job.next = 'implement';
      throw new Stop('queued', 'GitHub checks failed. The agent will fix them.');
    }
    if (checks.unclear.length) throw new Stop('needs-owner', 'These GitHub checks ended without a pass or a failure: ' + checks.unclear.join(', ') + '. Please look at the pull request.');
    if (checks.pending.length) wait('Waiting for GitHub checks: ' + checks.pending.join(', ') + '.');
    if (pr.mergeable_state === 'dirty' || pr.mergeable_state === 'behind') {
      job.mergeParent = workspace.fetchBase(job.baseBranch!);
      job.next = 'implement';
      throw new Stop('queued', 'The default branch moved. The change is being updated.');
    }
    if (job.ownerReviewReason) throw new Stop('needs-owner', job.ownerReviewReason + ' Reviewed and tested; please look at the pull request and merge it, or comment on the ticket with changes.');
    if (project.merge === 'owner') throw new Stop('needs-owner', 'Reviewed and tested. This project leaves merging to you.');
    if (!['clean', 'unstable', 'has_hooks'].includes(pr.mergeable_state)) wait('GitHub does not allow the merge yet (' + pr.mergeable_state + ').');
    let merged: any;
    try { merged = await query('PUT', '/pulls/' + job.prNumber + '/merge', { sha: job.headSha, merge_method: project.mergeMethod || 'squash' }); }
    catch (e) {
      if (e instanceof GitHubError && [405, 409, 422].includes(e.status)) wait('GitHub refused the merge (status ' + e.status + ').');
      throw e;
    }
    if (merged?.merged !== true) wait('GitHub did not confirm the merge.');
    job.mergeSha = merged.sha;
    this.store.transition(job, 'completed', 'Pull request ' + job.prNumber + ' is merged.');
  }
  private async checks(project: ExecutorProject, sha: string, query: JobRun['query']): Promise<{ pending: string[]; failed: string[]; unclear: string[] }> {
    const pending: string[] = [], failed: string[] = [], unclear: string[] = [];
    if (!project.requiredChecks?.length) return { pending, failed, unclear };
    const refused = (e: unknown) => { if (e instanceof GitHubError && e.status === 403 && !e.retryAt) return undefined; throw e; };
    // GitHub gives personal access tokens no right to read check runs; the jobs behind them carry the same names.
    const runs: any[] | undefined = await query('GET', '/commits/' + sha + '/check-runs?per_page=100&filter=latest').then(r => r.check_runs || [], refused)
      ?? await this.actionJobs(sha, query).catch(refused);
    const statuses: any[] | undefined = await query('GET', '/commits/' + sha + '/status?per_page=100').then(r => r.statuses || [], refused);
    for (const name of project.requiredChecks) {
      const matching = (runs || []).filter((r: any) => r.name === name), status = statuses?.find((s: any) => s.context === name);
      if (!runs && !status) throw new Stop('needs-owner', 'Reviewed. GitHub does not let the executor read the check ' + name + '. Please look at the pull request and merge it when its checks have passed.');
      const bad = matching.find((r: any) => r.status === 'completed' && r.conclusion !== 'success');
      if (bad && bad.conclusion !== 'failure') unclear.push(name + ' (' + bad.conclusion + ')');
      else if (bad) failed.push(name + ': ' + bad.conclusion + (bad.output?.summary ? '\n' + String(bad.output.summary).slice(0, 4000) : ''));
      else if (status && ['failure', 'error'].includes(status.state)) failed.push(name + ': ' + (status.description || status.state));
      else if (!(matching.length || status) || matching.some((r: any) => r.status !== 'completed') || status?.state === 'pending') pending.push(name);
    }
    return { pending, failed, unclear };
  }
  /** GitHub Actions jobs for a commit, in the shape of check runs. */
  private async actionJobs(sha: string, query: JobRun['query']): Promise<any[]> {
    const runs = (await query('GET', '/actions/runs?per_page=50&head_sha=' + sha)).workflow_runs || [], jobs: any[] = [];
    for (const run of runs) for (const j of (await query('GET', '/actions/runs/' + run.id + '/jobs?per_page=100&filter=latest')).jobs || []) {
      const steps = (j.steps || []).filter((s: any) => s.conclusion === 'failure').map((s: any) => s.name);
      jobs.push({ name: j.name, status: j.status, conclusion: j.conclusion, output: { summary: (steps.length ? 'Failed steps: ' + steps.join(', ') + '. ' : '') + (j.html_url || '') } });
    }
    return jobs;
  }
}

class JobRun {
  constructor(readonly job: TicketJob, readonly project: ExecutorProject, readonly workspace: JobWorkspace,
    readonly query: (method: string, suffix: string, body?: unknown) => Promise<any>) {}
}
