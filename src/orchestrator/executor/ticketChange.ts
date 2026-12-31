import * as path from 'path';
import { TicketParser } from '../../ticketParser';
import type { Ticket } from '../../types';

export const COMPLETED = /^(?:completed?|done)$/i;
export interface FoundTicket { path: string; column: string; markdown: string; ticket: Ticket; }

function columnOf(file: string, root: string): string { return file.slice(root.length + 1).split('/')[0]; }

/** Finds a ticket by file name, because it may have changed column since it was assigned. */
export function findTicket(files: string[], root: string, ticketPath: string, read: (file: string) => string): FoundTicket | undefined {
  const name = path.posix.basename(ticketPath);
  const matches = files.filter(f => path.posix.basename(f) === name);
  const file = matches.includes(ticketPath) ? ticketPath : matches.length === 1 ? matches[0] : undefined;
  if (!file) return undefined;
  const markdown = read(file), column = columnOf(file, root);
  return { path: file, column, markdown, ticket: TicketParser.parse('/' + file, markdown, '/' + root, column, null) };
}
/** Dependencies that are not in a completed column. Unknown IDs count as unfinished. */
export function unfinishedDependencies(dependsOn: string[], files: string[], root: string): string[] {
  const finished = files.filter(f => COMPLETED.test(columnOf(f, root))).map(f => path.posix.basename(f).toLowerCase());
  return dependsOn.filter(id => {
    const key = id.toLowerCase();
    return !finished.some(name => name.startsWith(key) && !/[a-z0-9]/.test(name[key.length] || ''));
  });
}
/** The ticket as it should read once the job's pull request is merged. */
export function completeTicket(found: FoundTicket, files: string[], root: string, agent: string, summary: string, date: string): { from: string; to: string; markdown: string } {
  const column = files.map(f => columnOf(f, root)).find(c => COMPLETED.test(c)) || 'Completed';
  let markdown = TicketParser.updateTicketAssignee(TicketParser.updateTicketStatus(found.markdown, 'Done'), agent);
  found.ticket.acceptanceCriteria.forEach((c, i) => { if (!c.done) markdown = TicketParser.toggleCriterion(markdown, i, true); });
  const entry = '- **' + date + '**: Implemented by ' + agent + '; independently reviewed. ' + summary.replace(/\s+/g, ' ').trim().slice(0, 400);
  const log = markdown.match(/^##\s+Work\s+Log[^\n]*\n/im);
  markdown = log ? markdown.slice(0, log.index! + log[0].length) + '\n' + entry + '\n' + markdown.slice(log.index! + log[0].length).replace(/^\s*\n/, '') : markdown.trimEnd() + '\n\n## Work Log\n\n' + entry + '\n';
  return { from: found.path, to: root + '/' + column + '/' + path.posix.basename(found.path), markdown };
}
