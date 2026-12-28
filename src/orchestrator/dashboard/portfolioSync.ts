import * as fs from 'fs';
import * as path from 'path';
import { TicketParser } from '../../ticketParser';
import { ticketDetailKey, writeTicketDetail, readVerifiedCachedMarkdown, gitBlobMatches, pruneTicketDetails } from './ticketDetails';
import { Ticket } from '../../types';
import { DependencyScheduler } from '../scheduler/dependencyScheduler';
import { PORTFOLIO_SNAPSHOT_MAX_BYTES, PortfolioBoardMode, PortfolioRepoStatus, PortfolioPullRequest, PortfolioSnapshotBoard, readPortfolioSnapshot } from './portfolioSnapshot';

export interface PortfolioProjectConfig {
  name: string;
  repository: string;
  credentialFile: string;
  ticketRoot?: string;
  completedColumns?: string[];
  boardMode?: PortfolioBoardMode;
  writeEnabled?: boolean;
}
export interface PortfolioSyncConfig {
  schemaVersion: 1;
  projects: PortfolioProjectConfig[];
}
type Request = (repository: string, suffix: string, token: string) => Promise<any>;
interface TreeEntry { path: string; mode: string; type: string; sha: string; }

async function github(repository: string, suffix: string, token: string): Promise<any> {
  const response = await fetch('https://api.github.com/repos/' + repository + suffix, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'agentic-kanban-factory', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error('GitHub API status ' + response.status + ' for ' + repository);
  return response.json();
}
function safePath(value: string): boolean {
  return typeof value === 'string' && !value.includes('\\') && !value.startsWith('/') &&
    value.split('/').every(part => !!part && part !== '.' && part !== '..' && !part.startsWith('.'));
}
function markdown(entry: TreeEntry): boolean {
  return entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755') &&
    safePath(entry.path) && /\.md$/i.test(entry.path) && !/^(readme|whatwhy)\.md$/i.test(path.posix.basename(entry.path));
}
function tokenFor(project: PortfolioProjectConfig): string {
  const stat = fs.statSync(project.credentialFile);
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('Credential file must be a private regular file');
  const token = fs.readFileSync(project.credentialFile, 'utf8').trim();
  if (!token || /[\r\n]/.test(token)) throw new Error('Missing credential for ' + project.name);
  return token;
}
async function repositoryStatus(repository: string, repo: any, query: (suffix: string) => Promise<any>): Promise<PortfolioRepoStatus> {
  if (typeof repo.default_branch !== 'string' || !repo.default_branch || repo.default_branch.length > 200 || typeof repo.private !== 'boolean') throw new Error('Repository metadata unavailable');
  const pushedAt = typeof repo.pushed_at === 'string' && repo.pushed_at.length <= 80 && Number.isFinite(Date.parse(repo.pushed_at)) ? repo.pushed_at : null;
  const result: PortfolioRepoStatus = { defaultBranch: repo.default_branch, private: repo.private, pushedAt, openPrs: [], openPrsAvailable: false };
  try {
    // One bounded page of open pull request metadata; never persist bodies, diffs, or source.
    const response = await query('/pulls?state=open&per_page=100&sort=updated&direction=desc');
    if (!Array.isArray(response)) throw new Error('Invalid pull request list');
    const numbers = new Set<number>();
    const openPrs: PortfolioPullRequest[] = response.slice(0,100).map((pr: any) => {
      if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || numbers.has(pr.number) || pr.state !== 'open' ||
          typeof pr.title !== 'string' || typeof pr.draft !== 'boolean' || typeof pr.updated_at !== 'string' || pr.updated_at.length > 80 || !Number.isFinite(Date.parse(pr.updated_at))) throw new Error('Invalid pull request metadata');
      numbers.add(pr.number);
      return {number: pr.number, title: pr.title.slice(0,500), draft: pr.draft, state: 'open', updatedAt: pr.updated_at,
        url: 'https://github.com/'+repository+'/pull/'+pr.number, author: typeof pr.user?.login === 'string' ? pr.user.login.slice(0,200) : 'Unknown'};
    });
    result.openPrs = openPrs;
    result.openPrsAvailable = true;
    // A full first page may be incomplete; avoid claiming an exact total.
    if (response.length >= 100) result.truncated = true;
  } catch { /* PR access is advisory; preserve the ticket board even on permission or rate-limit failure. */ }
  return result;
}
export async function syncPortfolio(config: PortfolioSyncConfig, output: string, request: Request = github): Promise<number> {
  if (config.schemaVersion !== 1 || !Array.isArray(config.projects) || !config.projects.length || config.projects.length > 50) throw new Error('Invalid portfolio configuration');
  const seen = new Set<string>();
  // Read and validate the previous bounded snapshot only once. Never reparse it for each ticket.
  let old: PortfolioSnapshotBoard[]=[];
  if (fs.existsSync(output)) {
    try { old=readPortfolioSnapshot(output); } catch { /* Rebuild a corrupt informational snapshot. */ }
  }
  const boards = [];
  for (const project of config.projects) {
    if (!project.name || seen.has(project.name) || (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(project.repository) || project.repository.split('/').some(part => part === '.' || part === '..')) || !project.credentialFile) throw new Error('Invalid or duplicate registered project');
    seen.add(project.name);
    if (project.boardMode !== undefined && project.boardMode !== 'tickets' && project.boardMode !== 'repository') throw new Error('Invalid board mode');
    if (project.writeEnabled !== undefined && typeof project.writeEnabled !== 'boolean') throw new Error('Invalid project write permission');
    const mode: PortfolioBoardMode = project.boardMode ?? 'tickets';
    const writeEnabled = mode === 'tickets' && project.writeEnabled === true;
    const ticketRoot = project.ticketRoot || 'Tickets';
    if (!safePath(ticketRoot)) throw new Error('Invalid ticket root');
    const token = tokenFor(project);
    const query = (suffix: string) => request(project.repository, suffix, token);
    const repo = await query('');
    const repoStatus = await repositoryStatus(project.repository, repo, query);
    if (mode === 'repository') {
      boards.push({ board: project.name, repository: project.repository, mode, writeEnabled, repoStatus, ready: [], blocked: [], completedCount: 0, columns: {}, tickets: [] });
      continue;
    }
    const commit = await query('/commits/' + encodeURIComponent(repo.default_branch));
    if (typeof commit.sha !== 'string' || typeof commit.commit?.tree?.sha !== 'string') throw new Error('Repository revision unavailable');
    const prior=old.find(b=>b.board===project.name&&b.repository===project.repository&&b.ticketRoot===ticketRoot&&b.mode==='tickets'&&b.revision&&Array.isArray(b.tickets));
    const priorTickets=new Map((prior?.tickets||[]).map(t=>[ticketRoot+'/'+t.ticketPath,t]));
    const cachedMarkdown=(fullPath:string,blobSha:string):string|undefined=>{
      const t=priorTickets.get(fullPath);
      if(!prior?.revision||!t?.detailKey||t.blobSha!==blobSha)return undefined;
      return readVerifiedCachedMarkdown(output,{key:t.detailKey,repository:project.repository,revision:prior.revision,ticketPath:fullPath,blobSha});
    };
    if(prior&&prior.revision===commit.sha&&prior.tickets?.every(t=>t.blobSha&&cachedMarkdown(ticketRoot+'/'+t.ticketPath,t.blobSha)!==undefined)){
      const {source:_source,asOf:_asOf,...persisted}=prior;
      boards.push({...persisted,mode,writeEnabled,repoStatus});continue;
    }
    let treeSha = commit.commit.tree.sha;
    for (const segment of ticketRoot.split('/')) {
      const tree = await query('/git/trees/' + encodeURIComponent(treeSha));
      const entry = (tree.tree as TreeEntry[]).find(e => e.path === segment && e.type === 'tree');
      if (!entry) throw new Error('Ticket root not found in ' + project.repository);
      treeSha = entry.sha;
    }
    const tree = await query('/git/trees/' + encodeURIComponent(treeSha) + '?recursive=1');
    if (!Array.isArray(tree.tree) || tree.truncated) throw new Error('Incomplete ticket tree for ' + project.repository);
    const entries = (tree.tree as TreeEntry[]).filter(markdown).sort((a, b) => a.path.localeCompare(b.path));
    const columns: Record<string, number> = Object.create(null);
    const ready: Ticket[] = [], completed: Ticket[] = [];
    const tickets: Array<{id:string;title:string;column:string;status:string;priority:string;summary:string;ticketPath:string;assignee:string|null;detailKey:string;blobSha:string}> = [];
    const completedColumns = new Set((project.completedColumns || ['Completed']).map(c => c.toLowerCase()));
    const files = entries.filter(entry => entry.path.split('/').length >= 2);
    // Bounded parallel reads reduce first-sync latency; only ticket Markdown, never project code or attachments.
    for (let offset = 0; offset < files.length; offset += 6) {
      const parsed = await Promise.all(files.slice(offset, offset + 6).map(async entry => {
        const parts = entry.path.split('/');
        const column = parts[0];
        const lower = parts.map(p => p.toLowerCase());
        const isReady = lower[0] === 'ready' || (lower[0] === 'backlog' && lower[1] === 'ready' && parts.length > 2);
        const isComplete = completedColumns.has(lower[0]);
        const fullPath=ticketRoot+'/'+entry.path;
        let content=cachedMarkdown(fullPath,entry.sha);
        if(content===undefined){
          const data=await query('/git/blobs/'+encodeURIComponent(entry.sha));
          if(data.encoding!=='base64'||typeof data.content!=='string'||data.content.length>1024*1024)throw new Error('Invalid ticket blob');
          const bytes=Buffer.from(data.content,'base64');
          content=bytes.toString('utf8');
          if(!gitBlobMatches(bytes,entry.sha))throw new Error('Ticket blob hash mismatch');
          // Preserve existing display behavior for legacy non-UTF-8 Markdown; its decoded bytes cannot become an immutable cache hit.
        }
        const virtualRoot = path.resolve('virtual-board');
        const file = path.join(virtualRoot, ...parts);
        const ticket = TicketParser.parse(file, content, virtualRoot, isComplete ? 'Completed' : isReady ? 'Ready' : column, parts.slice(1, -1).join('/') || null);
        const owner=content.match(/^\s*\|\s*\*{0,2}Owner\*{0,2}\s*\|\s*([^|\r\n]+)\|/im)?.[1]?.trim() || content.match(/^\s*\*{0,2}Owner:\*{0,2}\s*([^\r\n·|]+)/im)?.[1]?.trim();
        const detailKey=ticketDetailKey(project.repository,commit.sha,fullPath);
        writeTicketDetail(output,{key:detailKey,repository:project.repository,revision:commit.sha,ticketPath:fullPath,blobSha:entry.sha,markdown:content});
        return { column, isReady, isComplete, ticket, assignee: ticket.assignee || owner || null,detailKey,blobSha:entry.sha };
      }));
      for (const { column, isReady, isComplete, ticket, assignee,detailKey,blobSha } of parsed) {
        columns[column] = (columns[column] || 0) + 1;
        tickets.push({ id: ticket.id.slice(0,200), title: ticket.title.slice(0,500), column, status: ticket.status.slice(0,200), priority: ticket.priority.slice(0,200), summary: ticket.summary.slice(0,500), ticketPath: ticket.relativePath.slice(0,500), assignee: assignee?.slice(0,200)||null,detailKey,blobSha });
        if (isComplete) completed.push(ticket);
        else if (isReady) ready.push(ticket);
      }
    }
    const done = new Set(completed.map(t => t.id));
    const idCounts = new Map<string, number>();
    for (const ticket of [...ready, ...completed]) idCounts.set(ticket.id, (idCounts.get(ticket.id) || 0) + 1);
    const blocked: Array<{id: string; reason: string}> = [];
    const eligible = ready.filter(ticket => {
      let reason: string | undefined;
      if (idCounts.get(ticket.id) !== 1) reason = 'Duplicate ticket ID in this board';
      else if (!['ready', 'backlog'].includes(ticket.status.trim().toLowerCase())) reason = 'Ticket status is not ready/backlog';
      else if (!ticket.acceptanceCriteria.length) reason = 'Missing acceptance criteria';
      else {
        const unmet = ticket.dependsOn.filter(dep => !done.has(dep) || idCounts.get(dep) !== 1);
        if (unmet.length) reason = 'Unresolved dependencies: ' + unmet.join(', ');
      }
      if (reason) blocked.push({ id: ticket.id, reason: reason.slice(0, 500) });
      return !reason;
    });
    const planned = DependencyScheduler.getReadyTasks(new Map([[project.name, eligible]]), done)
      .map(({ticket}) => ({ id: ticket.id, title: ticket.title.slice(0, 500), priority: ticket.priority.slice(0, 200), ticketPath: ticket.relativePath.slice(0, 500) }));
    boards.push({ board: project.name, repository: project.repository, mode, writeEnabled, repoStatus, ticketRoot, revision: commit.sha, ready: planned, blocked, completedCount: completed.length, columns, tickets });
  }
  // All requested repositories must succeed before publishing the new operational snapshot.
  const snapshot = JSON.stringify({ schemaVersion: 1, asOf: new Date().toISOString(), boards }, null, 2);
  if (Buffer.byteLength(snapshot) > PORTFOLIO_SNAPSHOT_MAX_BYTES) throw new Error('Portfolio snapshot exceeds limit');
  const temp = output + '.tmp-' + process.pid;
  fs.writeFileSync(temp, snapshot, { encoding: 'utf8', mode: 0o640, flag: 'wx' });
  fs.renameSync(temp, output);
  pruneTicketDetails(output,new Set(boards.flatMap((b:any)=>b.tickets.map((t:any)=>t.detailKey))));
  return boards.length;
}
