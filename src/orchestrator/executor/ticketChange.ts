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
/** The ticket IDs in a dependency field, without comments and without words or dashes that mean "none". */
export function dependencyIds(dependsOn: string[]): string[] {
  // Commas inside a comment have split it, so put the field together before the comments are taken out.
  return dependsOn.join(', ').replace(/\([^()]*\)/g, ' ').split(/[,;]/).map(e => e.trim()).flatMap(entry => {
    if (!/[\p{L}\p{N}]/u.test(entry)) return [];
    if (!/\s/.test(entry) && !/^(?:none|n\/a|ingen|inga|inget)\.?$/i.test(entry)) return [entry];
    const ids = entry.match(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+\b/gi);
    // Wording without an ID that does not clearly say "none" still holds the ticket back.
    return ids || (/^(?:[\u2013\u2014]|(?:none|n\/a|ingen|inga|inget)(?![\p{L}\p{N}]))/iu.test(entry) ? [] : [entry]);
  });
}
/** Dependencies that are not in a completed column. Unknown IDs count as unfinished. */
export function unfinishedDependencies(dependsOn: string[], files: string[], root: string): string[] {
  const finished = files.filter(f => COMPLETED.test(columnOf(f, root))).map(f => path.posix.basename(f).toLowerCase());
  return dependencyIds(dependsOn).filter(id => {
    const key = id.toLowerCase();
    return !finished.some(name => name.startsWith(key) && !/[a-z0-9]/.test(name[key.length] || ''));
  });
}
export const MAX_WORK_LOG = 2000;
/** One line for the work log. A text that is too long ends after a whole sentence, or else after a whole word. */
export function workLogText(summary: string, max = MAX_WORK_LOG): string {
  const text = summary.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max - 4), sentence = Math.max(...['. ', '! ', '? '].map(e => head.lastIndexOf(e)));
  return sentence > max / 2 ? head.slice(0, sentence + 1) : head.slice(0, head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : head.length) + ' ...';
}
/** IDs at the start of new ticket file names that another ticket already has. */
export function takenIds(added: string[], existing: string[]): string[] {
  const id = (f: string) => /^[a-z][a-z0-9]*-\d+/i.exec(path.posix.basename(f))?.[0].toUpperCase();
  const seen = new Set(existing.map(id)), taken = new Set<string>();
  for (const f of added) { const v = id(f); if (v && seen.has(v)) taken.add(v); seen.add(v); }
  return [...taken];
}
/** The ticket as it should read once the job's pull request is merged. */
export function completeTicket(found: FoundTicket, files: string[], root: string, agent: string, summary: string, date: string): { from: string; to: string; markdown: string } {
  const column = files.map(f => columnOf(f, root)).find(c => COMPLETED.test(c)) || 'Completed';
  let markdown = TicketParser.updateTicketAssignee(TicketParser.updateTicketStatus(found.markdown, 'Done'), agent);
  found.ticket.acceptanceCriteria.forEach((c, i) => { if (!c.done) markdown = TicketParser.toggleCriterion(markdown, i, true); });
  const entry = '- **' + date + '**: Implemented by ' + agent + '. ' + workLogText(summary);
  const log = markdown.match(/^##\s+Work\s+Log[^\n]*\n/im);
  markdown = log ? markdown.slice(0, log.index! + log[0].length) + '\n' + entry + '\n' + markdown.slice(log.index! + log[0].length).replace(/^\s*\n/, '') : markdown.trimEnd() + '\n\n## Work Log\n\n' + entry + '\n';
  return { from: found.path, to: root + '/' + column + '/' + path.posix.basename(found.path), markdown };
}
