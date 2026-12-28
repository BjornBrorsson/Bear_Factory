import * as fs from 'fs';
import * as path from 'path';
import { TicketParser } from '../../ticketParser';
import { Ticket } from '../../types';
import { DependencyScheduler } from './dependencyScheduler';

export interface BoardPlan {
  board: string;
  ready: Array<{ id: string; title: string; priority: string; ticketPath: string }>;
  blocked: Array<{ id: string; reason: string }>;
  completedCount: number;
}

/**
 * Read only explicitly opted-in Backlog/Ready (or Ready) columns.
 * No agent or daemon is invoked, and IDs are scoped to a single board.
 * Physical path checks prevent a symlink/junction from escaping the workspace.
 */
export function planHeadlessBoards(workspaceRoot: string, boardPaths: string[] = ['Tickets']): BoardPlan[] {
  const root = fs.realpathSync(workspaceRoot);
  const seen = new Set<string>();
  const within = (base: string, target: string): boolean => {
    const rel = path.relative(base, target);
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  };
  const directories = (parent: string): fs.Dirent[] => fs.readdirSync(parent, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'));
  const child = (parent: string, name: string): string | undefined => {
    const entry = directories(parent).find(e => e.name.toLowerCase() === name.toLowerCase());
    if (!entry) return undefined;
    const candidate = path.join(parent, entry.name);
    const resolved = fs.realpathSync(candidate);
    return within(parent, resolved) ? resolved : undefined;
  };
  const scan = (directory: string | undefined, board: string, column: string): Ticket[] => {
    if (!directory) return [];
    const tickets: Ticket[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const candidate = path.join(dir, entry.name);
        if (!within(board, fs.realpathSync(candidate))) continue;
        if (entry.isDirectory()) walk(candidate);
        else if (entry.isFile() && /\.md$/i.test(entry.name) && !/^(readme|whatwhy)\.md$/i.test(entry.name)) {
          const content = fs.readFileSync(candidate, 'utf8');
          const parent = path.relative(board, dir).split(path.sep).slice(1).join('/');
          tickets.push(TicketParser.parse(candidate, content, board, column, parent || null, fs.statSync(candidate).mtimeMs));
        }
      }
    };
    walk(directory);
    return tickets;
  };

  return boardPaths.map(boardPath => {
    const requested = path.resolve(root, boardPath);
    if (!within(root, requested)) throw new Error('Board must be a directory inside the selected workspace: ' + boardPath);
    const board = fs.realpathSync(requested);
    if (!within(root, board) || !fs.statSync(board).isDirectory()) {
      throw new Error('Board must be a directory inside the selected workspace: ' + boardPath);
    }
    const identity = process.platform === 'win32' ? board.toLowerCase() : board;
    if (seen.has(identity)) throw new Error('Duplicate board: ' + boardPath);
    seen.add(identity);
    const name = path.relative(root, board).split(path.sep).join('/') || '.';
    const backlog = child(board, 'Backlog');
    const readyFolder = backlog ? child(backlog, 'Ready') : child(board, 'Ready');
    const readyTickets = scan(readyFolder, board, 'Ready');
    const completedTickets = scan(child(board, 'Completed'), board, 'Completed');
    const completed = new Set(completedTickets.map(ticket => ticket.id));
    const counts = new Map<string, number>();
    for (const ticket of [...readyTickets, ...completedTickets]) counts.set(ticket.id, (counts.get(ticket.id) || 0) + 1);
    const blocked: BoardPlan['blocked'] = [];
    const eligible = readyTickets.filter(ticket => {
      const status = ticket.status.trim().toLowerCase();
      let reason: string | undefined;
      if ((counts.get(ticket.id) || 0) > 1) reason = 'Duplicate ticket ID in this board';
      else if (!['ready', 'backlog'].includes(status)) reason = 'Ticket status is not ready/backlog';
      else if (!ticket.acceptanceCriteria.length) reason = 'Missing acceptance criteria';
      else {
        const unmet = ticket.dependsOn.filter(dep => !completed.has(dep) || counts.get(dep) !== 1);
        if (unmet.length) reason = 'Unresolved dependencies: ' + unmet.join(', ');
      }
      if (reason) blocked.push({ id: ticket.id, reason });
      return !reason;
    });
    const ready = DependencyScheduler.getReadyTasks(new Map([[name, eligible]]), completed)
      .map(({ ticket }) => ({ id: ticket.id, title: ticket.title, priority: ticket.priority, ticketPath: ticket.relativePath }));
    return { board: name, ready, blocked, completedCount: completed.size };
  });
}
