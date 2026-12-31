import type { Project } from './config';
import { record } from './safeInputs';

const text = (v: unknown, max: number): string | null => typeof v === 'string' ? v.slice(0, max) : null;
const time = (v: unknown): string | null => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const amount = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const list = (v: unknown, max: number): Record<string, unknown>[] => Array.isArray(v) ? v.slice(0, max).map(record) : [];
const pullRequest = (v: unknown): string | null => typeof v === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(v) ? v : null;

/** Copies only known fields of jobs in the configured projects. An old summary is never evidence of running work. */
export function projectJobs(raw: unknown, projects: Project[], maxAgeSeconds: number, now: number): Record<string, unknown> {
  const snapshot = record(raw);
  if (snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.rows)) throw Error('Invalid job summary');
  const capturedAt = time(snapshot.capturedAt);
  const stale = !capturedAt || snapshot.available !== true || Date.parse(capturedAt) > now + 5000 || now - Date.parse(capturedAt) > maxAgeSeconds * 1000;
  const jobs = list(snapshot.rows, 200).flatMap(r => {
    const project = projects.find(p => p.repository === r.repository && p.board === r.project);
    if (!project) return [];
    const tests = r.tests ? record(r.tests) : null, review = r.review ? record(r.review) : null;
    return [{
      jobId: text(r.id, 40), project: project.alias, ticketId: text(r.ticketId, 200), title: text(r.title, 500), state: text(r.state, 40), active: !stale && r.active === true,
      message: text(r.message, 1000), question: text(r.question, 1000), agent: text(r.provider, 40), recommendedAgent: text(r.recommendedProvider, 40),
      createdAt: time(r.createdAt), updatedAt: time(r.updatedAt), pullRequest: pullRequest(r.prUrl), mergeCommit: text(r.mergeSha, 40),
      tests: tests && { passed: tests.passed === true, checkedAt: time(tests.checkedAt) },
      review: review && { approved: review.approved === true, checkedAt: time(review.checkedAt), findings: Array.isArray(review.findings) ? review.findings.slice(0, 30).map(f => text(f, 1000)) : [] },
      sessions: list(r.sessions, 20).map(s => ({
        role: text(s.role, 40), provider: text(s.provider, 40), sessionId: text(s.sessionId, 100), state: text(s.state, 40), active: !stale && s.active === true,
        startedAt: time(s.startedAt), lastSeenAt: time(s.lastSeenAt), finishedAt: time(s.finishedAt), lastMessage: text(s.lastMessage, 500), error: text(s.error, 500),
        usedPercentBefore: amount(s.usedPercentBefore), usedPercentAfter: amount(s.usedPercentAfter)
      })),
      events: list(r.events, 10).map(e => ({ at: time(e.at), text: text(e.text, 1100) }))
    }];
  });
  return { capturedAt, stale, truncated: snapshot.truncated === true, jobs };
}
