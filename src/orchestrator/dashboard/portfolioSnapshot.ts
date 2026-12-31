import * as fs from 'fs';
import { BoardPlan } from '../scheduler/headlessBoardPlan';

export const PORTFOLIO_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
export type PortfolioBoardMode = 'tickets' | 'repository';
export interface PortfolioPullRequest {
  number: number;
  title: string;
  draft: boolean;
  state: 'open';
  updatedAt: string;
  url: string;
  author: string;
}
export interface PortfolioRepoStatus {
  defaultBranch: string;
  private: boolean;
  pushedAt: string | null;
  openPrs: PortfolioPullRequest[];
  openPrsAvailable: boolean;
  truncated?: boolean;
}

export interface PortfolioSnapshotBoard extends BoardPlan {
  mode: PortfolioBoardMode;
  writeEnabled: boolean;
  repoStatus?: PortfolioRepoStatus;
  source: 'snapshot';
  asOf: string;
  revision?: string;
  columns: Record<string, number>;
  repository?: string;
  ticketRoot?: string;
  tickets?: Array<{id:string;title:string;column:string;status:string;priority:string;summary:string;ticketPath:string;assignee?:string|null;detailKey?:string;blobSha?:string}>;
}

const text = (value: unknown, length = 200): string => {
  if (typeof value !== 'string' || value.length > length) throw new Error('Invalid snapshot text');
  return value;
};
const count = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid snapshot count');
  return value;
};

const timestamp = (value: unknown): string => {
  const result = text(value, 80);
  if (!Number.isFinite(Date.parse(result))) throw new Error('Invalid snapshot timestamp');
  return result;
};
function readRepoStatus(raw: any, repository: string | undefined): PortfolioRepoStatus | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw.private !== 'boolean' || typeof raw.openPrsAvailable !== 'boolean' || !repository ||
      !Array.isArray(raw.openPrs) || raw.openPrs.length > 100 || (raw.truncated !== undefined && typeof raw.truncated !== 'boolean')) throw new Error('Invalid repository metadata');
  const defaultBranch = text(raw.defaultBranch);
  if (!defaultBranch) throw new Error('Missing default branch');
  const numbers = new Set<number>();
  const openPrs: PortfolioPullRequest[] = raw.openPrs.map((pr: any) => {
    const number = count(pr.number);
    if (!number || numbers.has(number) || pr.state !== 'open' || typeof pr.draft !== 'boolean' ||
        pr.url !== 'https://github.com/'+repository+'/pull/'+number) throw new Error('Invalid pull request metadata');
    numbers.add(number);
    return { number, title: text(pr.title, 500), draft: pr.draft, state: 'open', updatedAt: timestamp(pr.updatedAt), url: text(pr.url, 300), author: text(pr.author) };
  });
  return {defaultBranch, private: raw.private, pushedAt: raw.pushedAt === null ? null : timestamp(raw.pushedAt), openPrs, openPrsAvailable: raw.openPrsAvailable, truncated: raw.truncated === true || undefined};
}

/** A private snapshot is informational only and never a dispatch source. */
export function readPortfolioSnapshot(file: string): PortfolioSnapshotBoard[] {
  if (fs.statSync(file).size > PORTFOLIO_SNAPSHOT_MAX_BYTES) throw new Error('Portfolio snapshot exceeds 4 MiB');
  return parsePortfolioSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** Parse bounded publisher bytes already read by a protected input adapter. */
export function parsePortfolioSnapshot(value: unknown): PortfolioSnapshotBoard[] {
  const raw = value as any;
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !Array.isArray(raw.boards) || raw.boards.length > 50) throw new Error('Invalid portfolio snapshot');
  const asOf = text(raw.asOf);
  if (!Number.isFinite(Date.parse(asOf))) throw new Error('Invalid snapshot timestamp');
  return raw.boards.map((board: any) => {
    if (!Array.isArray(board.ready) || !Array.isArray(board.blocked) || !board.columns || typeof board.columns !== 'object' ||
        Array.isArray(board.columns) || board.ready.length > 1000 || board.blocked.length > 1000) throw new Error('Invalid snapshot board');
    if (board.mode !== undefined && board.mode !== 'tickets' && board.mode !== 'repository') throw new Error('Invalid board mode');
    if (board.writeEnabled !== undefined && typeof board.writeEnabled !== 'boolean') throw new Error('Invalid board write permission');
    const mode: PortfolioBoardMode = board.mode ?? 'tickets';
    if (mode === 'repository' && (board.ready.length || board.blocked.length || board.completedCount || Object.keys(board.columns).length || (board.tickets && board.tickets.length))) throw new Error('Repository-only board contains ticket data');
    const repository = board.repository ? text(board.repository) : undefined;
    return {
      board: text(board.board),
      mode,
      writeEnabled: mode === 'tickets' && board.writeEnabled === true,
      repoStatus: readRepoStatus(board.repoStatus, repository),
      source: 'snapshot' as const,
      asOf,
      revision: board.revision ? text(board.revision, 80) : undefined,
      repository,
      ticketRoot: board.ticketRoot ? text(board.ticketRoot) : undefined,
      tickets: Array.isArray(board.tickets) && board.tickets.length <= 5000 ? board.tickets.map((t:any)=>({id:text(t.id),title:text(t.title,500),column:text(t.column),status:text(t.status),priority:text(t.priority),summary:text(t.summary,500),ticketPath:text(t.ticketPath,500),assignee:t.assignee===null||t.assignee===undefined?null:text(t.assignee),detailKey:t.detailKey?text(t.detailKey,64):undefined,blobSha:t.blobSha?text(t.blobSha,40):undefined})) : undefined,
      completedCount: count(board.completedCount),
      columns: Object.fromEntries(Object.entries(board.columns).map(([name, value]) => [text(name, 100), count(value)])),
      ready: board.ready.map((ticket: any) => ({ id: text(ticket.id), title: text(ticket.title, 500), priority: text(ticket.priority), ticketPath: text(ticket.ticketPath, 500) })),
      blocked: board.blocked.map((ticket: any) => ({ id: text(ticket.id), reason: text(ticket.reason, 500) }))
    };
  });
}
