import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';

/**
 * One durable record per ticket job. The executor is the only writer; the
 * dashboard and API read the same files, so what they show is what happened.
 */
export const JOB_STATES = [
  'queued', 'paused', 'implementing', 'verifying', 'reviewing', 'awaiting-ci',
  'needs-owner', 'interrupted', 'failed', 'blocked', 'completed'
] as const;
export type JobState = typeof JOB_STATES[number];
/** An agent process or its checks should be alive in these states. */
export const ACTIVE_STATES: readonly JobState[] = ['implementing', 'verifying', 'reviewing'];
/** The ticket can be worked on again only through a new, explicit assignment. */
export const TERMINAL_STATES: readonly JobState[] = ['failed', 'blocked', 'completed'];

export interface SessionUsage { inputTokens: number; outputTokens: number; }
export interface JobSession {
  role: 'implementation' | 'review';
  provider: string;
  model: string;
  /** The provider's own session/thread ID, taken from its event stream. Null until the provider reports it. */
  sessionId: string | null;
  state: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: string;
  lastSeenAt: string;
  finishedAt?: string;
  pid?: number;
  /** Kernel start time of the process, so a reused PID is never mistaken for it. */
  processStart?: string;
  lastMessage?: string;
  usage?: SessionUsage;
  /** Included-usage reading that allowed the session to start. */
  usageBefore?: UsageCheck;
  /** First reading taken after the session ended. Missing until the capacity snapshot has refreshed. */
  usageAfter?: UsageCheck;
  error?: string;
}
export interface UsageCheck { checkedAt: string; provider: string; allowed: boolean; reason: string; observedAt: string | null; usedPercent: number | null; }
export interface JobEvent { at: string; text: string; }
export interface TicketJob {
  schemaVersion: 1;
  id: string;
  source: 'assignment' | 'api' | 'ready-queue';
  project: string;
  repository: string;
  ticketId: string;
  ticketPath: string;
  title: string;
  /** Agent the owner asked for, or 'auto'. */
  requestedAgent: string;
  provider?: string;
  recommendedProvider?: string;
  state: JobState;
  message: string;
  /** Step to run when the job is picked up; survives pauses and restarts. */
  next: JobStep;
  /** A paused job is not looked at again before this time. */
  notBefore?: string;
  /** Owner requests already applied to this job. */
  requestIds: string[];
  attempts: number;
  /** Consecutive infrastructure errors, not agent failures. */
  errors?: number;
  reviewFailures?: number;
  /** Sessions in a row that were cut off from outside. They do not count as attempts. */
  cutOffs?: number;
  /** Provider whose account owns the current work tree. */
  workTree?: string;
  /** The work tree may hold work of a session that no commit has yet. */
  unsaved?: boolean;
  mergeSummary?: string;
  /** Branch a cloud session pushes to, and the commit it was given to start from. */
  cloudBranch?: string;
  cloudFrom?: string;
  /** Unreviewed commit that an earlier, failed job for this ticket left on its exchange branch. */
  adopted?: string;
  createdAt: string;
  updatedAt: string;
  branch: string;
  baseBranch?: string;
  baseSha?: string;
  headSha?: string;
  prNumber?: number;
  prUrl?: string;
  mergeSha?: string;
  /** Default-branch commit being merged into the job branch, until the merge is committed. */
  mergeParent?: string;
  ciSince?: string;
  question?: string;
  askedAt?: string;
  /** The owner answered the question that stopped this job before work began. */
  ownerCleared?: boolean;
  /** Text handed to the next implementation turn: failed checks, review findings or an owner's answer. */
  feedback?: string;
  ownerReviewReason?: string;
  verification?: { passed: boolean; headSha: string; checkedAt: string; commands: { command: string; exitCode: number }[] };
  review?: { approved: boolean; headSha: string; checkedAt: string; sessionId: string; patchId: string; findings: string[] };
  sessions: JobSession[];
  events: JobEvent[];
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_JOB_BYTES = 512 * 1024;
const MAX_EVENTS = 100;
export type JobStep = 'implement' | 'verify' | 'review' | 'publish' | 'ci';
export const isTerminal = (job: TicketJob): boolean => TERMINAL_STATES.includes(job.state);

export class TicketJobStore {
  constructor(public readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error('Job directory must be absolute');
  }
  public initialize(): void { fs.mkdirSync(path.join(this.root, 'locks'), { recursive: true, mode: 0o750 }); }

  private file(id: string): string {
    if (!UUID.test(id)) throw new Error('Invalid job ID');
    return path.join(this.root, 'ticket-job-' + id + '.json');
  }
  /** Keyed on the file name, which stays the same when a ticket moves between columns. */
  private lockFile(repository: string, ticketPath: string): string {
    return path.join(this.root, 'locks', createHash('sha256').update(JSON.stringify([repository.toLowerCase(), path.posix.basename(ticketPath)])).digest('hex') + '.lock');
  }
  public get(id: string): TicketJob | undefined {
    const file = this.file(id);
    if (!fs.existsSync(file)) return undefined;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_JOB_BYTES) throw new Error('Invalid job record');
    const job = JSON.parse(fs.readFileSync(file, 'utf8')) as TicketJob;
    if (job.schemaVersion !== 1 || job.id !== id || !JOB_STATES.includes(job.state) || !Array.isArray(job.sessions) || !Array.isArray(job.events)) throw new Error('Invalid job record');
    return job;
  }
  public list(): { jobs: TicketJob[]; invalid: number } {
    if (!fs.existsSync(this.root)) return { jobs: [], invalid: 0 };
    const jobs: TicketJob[] = [];
    let invalid = 0;
    for (const name of fs.readdirSync(this.root)) {
      const id = name.match(/^ticket-job-([a-f0-9-]{36})\.json$/)?.[1];
      if (!id) continue;
      try { jobs.push(this.get(id)!); } catch { invalid++; }
    }
    return { jobs: jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)), invalid };
  }
  /** Takes the ticket's lock for a job. The lock is created exclusively. */
  private claim(job: Pick<TicketJob, 'id' | 'repository' | 'ticketPath'>): boolean {
    const lock = this.lockFile(job.repository, job.ticketPath);
    if (fs.existsSync(lock)) {
      const holder = fs.readFileSync(lock, 'utf8').trim();
      let held: TicketJob | undefined;
      try { held = UUID.test(holder) ? this.get(holder) : undefined; }
      catch { return false; } // An unreadable record may still own the ticket.
      if (held && !isTerminal(held)) return false;
      // Otherwise the lock was left by a crash before the record was written, or after the job ended.
      fs.unlinkSync(lock);
    }
    try { fs.writeFileSync(lock, job.id, { flag: 'wx', mode: 0o640 }); }
    catch (error: any) { if (error.code === 'EEXIST') return false; throw error; }
    return true;
  }
  /** Puts an ended job back to work with everything it has, for a new assignment. */
  public reopen(job: TicketJob, requestIds: string[], requestedAgent: string, ownerNotes: string[] = []): boolean {
    if (job.state !== 'failed' && job.state !== 'blocked' || !this.claim(job)) return false;
    if (job.state === 'blocked') job.feedback = (job.feedback ? job.feedback + '\n\n' : '') + 'The work stopped earlier with this message: ' + job.message +
      '\nThe ticket has been assigned again since then. Check whether the obstacle remains, and finish the work if it does not. New ticket files that you add are part of the change.';
    Object.assign(job, { requestedAgent, attempts: 0, errors: 0, reviewFailures: 0, cutOffs: 0, requestIds: [...new Set([...job.requestIds, ...requestIds])] });
    // Comments on the ticket since the job ended, such as the answer to what stopped it. They come first, because long feedback is cut at the end.
    if (ownerNotes.length) {
      job.feedback = 'The owner wrote since then:\n' + ownerNotes.join('\n\n') + (job.feedback ? '\n\n' + job.feedback : '');
      job.next = 'implement';
    }
    // The checks decide again whether an earlier review still covers the change.
    if (job.next === 'publish') job.next = 'verify';
    delete job.recommendedProvider;
    delete job.notBefore;
    this.transition(job, 'queued', 'Assigned again to ' + requestedAgent + '. Work continues from what the job already has.');
    return true;
  }
  /**
   * Claims the ticket and records the job. Returns undefined when another job
   * holds the ticket. The lock is created exclusively, so two claims cannot both win.
   */
  public create(input: Pick<TicketJob, 'id' | 'source' | 'project' | 'repository' | 'ticketId' | 'ticketPath' | 'title' | 'requestedAgent'>, requestIds: string[] = []): TicketJob | undefined {
    if (this.get(input.id) || !this.claim(input)) return undefined;
    const now = new Date().toISOString();
    const slug = input.ticketId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'ticket';
    const job: TicketJob = {
      schemaVersion: 1, ...input, state: 'queued', message: 'Waiting for an agent.', next: 'implement', requestIds, attempts: 0, createdAt: now, updatedAt: now,
      branch: 'factory/' + slug + '-' + input.id.slice(0, 8), sessions: [], events: [{ at: now, text: 'Job created.' }]
    };
    this.save(job);
    return job;
  }
  public save(job: TicketJob): void {
    job.updatedAt = new Date().toISOString();
    job.events = job.events.slice(-MAX_EVENTS);
    const file = this.file(job.id), temp = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(job, null, 1), { flag: 'wx', mode: 0o640 });
    fs.renameSync(temp, file);
    if (isTerminal(job)) {
      const lock = this.lockFile(job.repository, job.ticketPath);
      if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8').trim() === job.id) fs.unlinkSync(lock);
    }
  }
  public transition(job: TicketJob, state: JobState, message: string): void {
    job.state = state;
    job.message = message.slice(0, 1000);
    job.events.push({ at: new Date().toISOString(), text: state + ': ' + job.message });
    this.save(job);
  }
}
