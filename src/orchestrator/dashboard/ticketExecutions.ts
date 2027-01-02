import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { ACTIVE_STATES, JobState, TERMINAL_STATES, TicketJob, TicketJobStore } from '../executor/jobStore';
import { processStart } from '../executor/providerSession';

/** A running session writes a heartbeat every 30 seconds; without a fresh one it is not shown as active. */
const FRESH_MS = 3 * 60000;
const MAX_ROWS = 100;

export interface TicketExecutionSession {
  role: string; provider: string; model: string; sessionId: string | null; state: string; active: boolean;
  startedAt: string; lastSeenAt: string; finishedAt: string | null; lastMessage: string | null; error: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  usedPercentBefore: number | null; usedPercentAfter: number | null;
}
export interface TicketExecutionRow {
  id: string; source: string; project: string; repository: string; ticketId: string; ticketPath: string; title: string;
  requestedAgent: string; provider: string | null; recommendedProvider: string | null; state: JobState; active: boolean; message: string;
  question: string | null; attempts: number; createdAt: string; updatedAt: string; branch: string; headSha: string | null;
  prUrl: string | null; mergeSha: string | null;
  tests: { passed: boolean; checkedAt: string; commands: { command: string; exitCode: number }[] } | null;
  review: { approved: boolean; checkedAt: string; sessionId: string; findings: string[] } | null;
  sessions: TicketExecutionSession[]; events: { at: string; text: string }[];
}
export interface TicketExecutions { configured: boolean; available: boolean; invalidRecords: number; truncated: boolean; rows: TicketExecutionRow[]; }

function project(job: TicketJob, now: number): TicketExecutionRow {
  const sessions = job.sessions.map(s => ({
    role: s.role, provider: s.provider, model: s.model, sessionId: s.sessionId, state: s.state,
    active: s.state === 'running' && now - Date.parse(s.lastSeenAt) <= FRESH_MS,
    startedAt: s.startedAt, lastSeenAt: s.lastSeenAt, finishedAt: s.finishedAt ?? null, lastMessage: s.lastMessage ?? null, error: s.error ?? null,
    usage: s.usage ?? null, usedPercentBefore: s.usageBefore?.usedPercent ?? null, usedPercentAfter: s.usageAfter?.usedPercent ?? null
  }));
  return {
    id: job.id, source: job.source, project: job.project, repository: job.repository, ticketId: job.ticketId, ticketPath: job.ticketPath, title: job.title,
    requestedAgent: job.requestedAgent, provider: job.provider ?? null, recommendedProvider: job.recommendedProvider ?? null, state: job.state,
    active: ACTIVE_STATES.includes(job.state) && (sessions.some(s => s.active) || now - Date.parse(job.updatedAt) <= FRESH_MS),
    message: job.message, question: job.question ?? null, attempts: job.attempts, createdAt: job.createdAt, updatedAt: job.updatedAt, branch: job.branch,
    headSha: job.headSha ?? null, prUrl: job.prUrl ?? null, mergeSha: job.mergeSha ?? null,
    tests: job.verification ? { passed: job.verification.passed, checkedAt: job.verification.checkedAt, commands: job.verification.commands } : null,
    review: job.review ? { approved: job.review.approved, checkedAt: job.review.checkedAt, sessionId: job.review.sessionId, findings: job.review.findings } : null,
    sessions, events: job.events.slice(-30)
  };
}
/** Read-only view of the executor's own records, newest first. */
export function readTicketExecutions(directory?: string, now = Date.now()): TicketExecutions {
  if (!directory) return { configured: false, available: false, invalidRecords: 0, truncated: false, rows: [] };
  try {
    if (!fs.statSync(directory).isDirectory()) throw new Error('Not a directory');
    const { jobs, invalid } = new TicketJobStore(directory).list();
    const sorted = jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { configured: true, available: true, invalidRecords: invalid, truncated: sorted.length > MAX_ROWS, rows: sorted.slice(0, MAX_ROWS).map(j => project(j, now)) };
  } catch { return { configured: true, available: false, invalidRecords: 0, truncated: false, rows: [] }; }
}
/** The job that took this owner request, if the executor has picked it up. */
export type TicketExecutionStatus = TicketExecutionRow & { waitReason: WaitReason | null; retryAt: string | null };
const status = (job: TicketJob, now: number): TicketExecutionStatus =>
  ({ ...project(job, now), waitReason: waitReason(job), retryAt: ['paused', 'interrupted'].includes(job.state) ? job.notBefore ?? null : null });
export function findTicketExecution(directory: string, requestId: string, now = Date.now()): TicketExecutionStatus | undefined {
  const job = new TicketJobStore(directory).list().jobs.find(j => j.requestIds.includes(requestId));
  return job && status(job, now);
}
/** Unfinished jobs first, then the latest finished ones. */
export function listTicketExecutions(directory: string, now = Date.now()): TicketExecutionStatus[] {
  const finished = (j: TicketJob) => Number(TERMINAL_STATES.includes(j.state));
  return new TicketJobStore(directory).list().jobs.sort((a, b) => finished(a) - finished(b) || b.updatedAt.localeCompare(a.updatedAt)).map(j => status(j, now));
}
/** Whether the process that holds the executor lock is still alive. */
export function executorRunning(directory: string): boolean {
  try {
    const [pid, started] = fs.readFileSync(path.join(directory, 'executor.lock'), 'utf8').trim().split(' ');
    return !!started && processStart(Number(pid)) === started;
  } catch { return false; }
}

export const WAIT_REASONS = ['no-agent-with-usage', 'usage-limit', 'usage-reading-unavailable', 'agent-not-connected', 'waiting-for-other-work', 'executor-restarted', 'session-failed', 'temporary-error', 'other'] as const;
export type WaitReason = typeof WAIT_REASONS[number];
/** Matches the executor's own wording, so that no free text has to be passed on. Unknown wording is 'other'. */
const WAIT_TEXT: [RegExp, WaitReason][] = [
  [/tried again\.$/, 'temporary-error'],
  [/no approved agent has confirmed included usage/i, 'no-agent-with-usage'],
  [/% of the included usage is spent|reached its included usage limit/, 'usage-limit'],
  [/ is paused: /, 'usage-reading-unavailable'],
  [/is not connected to the executor for this project/, 'agent-not-connected'],
  [/^Waiting for /, 'waiting-for-other-work'],
  [/^The executor (?:restarted|stopped)/, 'executor-restarted'],
  [/^The (?:session failed|review gave no verdict)/, 'session-failed']
];
/** Why a paused or interrupted job is not running; null in every other state. */
export function waitReason(job: Pick<TicketJob, 'state' | 'message'>): WaitReason | null {
  if (job.state !== 'paused' && job.state !== 'interrupted') return null;
  return WAIT_TEXT.find(([text]) => text.test(job.message))?.[1] ?? 'other';
}

export interface ExecutorAgents { repository: string; agents: string[]; }
const AGENTS_FILE = 'agents.json';
/** The agents the executor can start for each project. */
export function publishExecutorAgents(directory: string, projects: ExecutorAgents[]): void {
  const file = path.join(directory, AGENTS_FILE), temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ schemaVersion: 1, projects }), { flag: 'wx', mode: 0o640 });
  fs.renameSync(temp, file);
}
/** Empty when no executor serves the project. */
export function readExecutorAgents(directory: string | undefined, repository: string): string[] {
  if (!directory) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(directory, AGENTS_FILE), 'utf8'));
    const agents = raw.schemaVersion === 1 && raw.projects.find((p: ExecutorAgents) => p.repository.toLowerCase() === repository.toLowerCase())?.agents;
    return Array.isArray(agents) ? agents.filter(a => typeof a === 'string' && /^[a-z0-9-]{1,40}$/.test(a)) : [];
  } catch { return []; }
}

export const EXECUTION_SNAPSHOT_MAX_BYTES = 512 * 1024;
/** Writes a bounded summary, newest jobs first, for a reader that cannot open the job directory. */
export function publishTicketExecutions(directory: string, file: string): void {
  const view = readTicketExecutions(directory), short = (v: string | null) => v && v.slice(0, 500);
  let rows = view.rows.map(r => ({ ...r, events: r.events.slice(-10), sessions: r.sessions.map(s => ({ ...s, lastMessage: short(s.lastMessage), error: short(s.error) })) }));
  let text = '';
  do {
    text = JSON.stringify({ schemaVersion: 1, capturedAt: new Date().toISOString(), available: view.available, truncated: view.truncated || rows.length < view.rows.length, rows });
    if (Buffer.byteLength(text) <= EXECUTION_SNAPSHOT_MAX_BYTES) break;
    rows = rows.slice(0, Math.floor(rows.length / 2));
  } while (rows.length);
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o640 });
  fs.renameSync(temp, file);
}
