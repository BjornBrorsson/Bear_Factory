import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { killGroup, killLeftovers, runMark, runnerEnvironment } from './providerSession';

export interface RunAs { uid?: number; gid?: number; home: string; path?: string; }
const MAX_NEW_TICKETS = 30;
export interface CommandResult { exitCode: number; output: string; }
/** Repositories use SHA-1 or SHA-256 object names. */
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/**
 * Git data stays in a directory only the executor can read. Agents get a plain
 * file tree: no credentials, no remote and no way to alter history or hooks.
 */
export class JobWorkspace {
  private readonly gitDir: string;
  constructor(private readonly root: string, private readonly remote: string, private readonly token: string | undefined,
    private readonly author: { name: string; email: string }) {
    if (!path.isAbsolute(root)) throw new Error('Workspace must be absolute');
    this.gitDir = path.join(root, 'git');
  }
  public tree(name: 'work' | 'verify' | 'review'): string { return path.join(this.root, name); }

  private git(args: string[], options: { tree?: string; input?: string; auth?: boolean; allowFailure?: boolean; standalone?: boolean } = {}): string {
    const settings: [string, string][] = [['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['gc.auto', '0'], ['core.quotePath', 'false'], ['commit.gpgSign', 'false']];
    // Through the environment, so the token never appears in a process list or on disk.
    if (options.auth && this.token) settings.push(['http.https://github.com/.extraheader', 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + this.token).toString('base64')]);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: this.root, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: this.author.name, GIT_AUTHOR_EMAIL: this.author.email, GIT_COMMITTER_NAME: this.author.name, GIT_COMMITTER_EMAIL: this.author.email,
      GIT_CONFIG_COUNT: String(settings.length), ...(options.standalone ? {} : { GIT_DIR: this.gitDir, GIT_WORK_TREE: options.tree || this.root })
    };
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'NO_PROXY']) if (process.env[name]) env[name] = process.env[name];
    settings.forEach(([key, value], i) => { env['GIT_CONFIG_KEY_' + i] = key; env['GIT_CONFIG_VALUE_' + i] = value; });
    const r = cp.spawnSync('git', args, { cwd: options.tree || this.root, env, input: options.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60000 });
    if (r.error) throw new Error('git ' + args[0] + ' could not run: ' + r.error.message);
    if (r.status !== 0 && !options.allowFailure) throw new Error('git ' + args[0] + ' failed: ' + (r.stderr || '').trim().slice(-500));
    return r.stdout;
  }
  private sha(ref: string): string {
    const value = this.git(['rev-parse', '--verify', ref + '^{commit}']).trim();
    if (!SHA.test(value)) throw new Error('Unexpected revision');
    return value;
  }

  /** Fetches the default branch and returns its current commit. */
  public fetchBase(branch: string): string {
    fs.mkdirSync(this.root, { recursive: true });
    // Bubblewrap must be able to read every directory above the workspace. The trees and the Git data below stay private.
    fs.chmodSync(this.root, 0o755);
    if (!fs.existsSync(this.gitDir)) {
      // The local copy must use the same object format as the remote, or the fetch is refused.
      const tip = this.git(['ls-remote', this.remote, 'refs/heads/' + branch], { auth: true, standalone: true }).split(/\s/)[0];
      if (!SHA.test(tip)) throw new Error('The default branch was not found');
      this.git(['init', '-q', '--bare', '--object-format=' + (tip.length === 64 ? 'sha256' : 'sha1'), this.gitDir], { standalone: true });
      fs.chmodSync(this.gitDir, 0o700);
    }
    this.git(['fetch', '-q', '--no-tags', this.remote, '+refs/heads/' + branch + ':refs/factory/base'], { auth: true });
    return this.sha('refs/factory/base');
  }
  public read(sha: string, file: string): string { return this.git(['cat-file', 'blob', sha + ':' + file]); }
  public list(sha: string, directory: string): string[] {
    return this.git(['ls-tree', '-r', '-z', '--name-only', sha, '--', directory + '/']).split('\0').filter(Boolean);
  }

  /** Writes one commit's files to a new, empty directory owned by the account that will use it. */
  public materialize(sha: string, name: 'work' | 'verify' | 'review', owner: RunAs): string {
    const tree = this.tree(name);
    fs.rmSync(tree, { recursive: true, force: true });
    fs.mkdirSync(tree, { mode: 0o700 });
    this.git(['read-tree', '--reset', sha]);
    this.git(['checkout-index', '-a', '-f'], { tree });
    this.handOver(tree, owner);
    return tree;
  }
  /** Gives an account the files that another one worked on. */
  public handOver(tree: string, owner: RunAs): void {
    if (owner.uid === undefined) return;
    const r = cp.spawnSync('chown', ['-R', '-h', owner.uid + ':' + (owner.gid ?? owner.uid), tree], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('Workspace ownership could not be set');
  }

  /**
   * Prepares the job branch merged with the current base. Returns the conflicting
   * files outside the ticket board; their conflict markers are left in the tree.
   */
  public mergeBase(head: string, base: string, ticketRoot: string, owner: RunAs): string[] {
    const tree = this.tree('work');
    fs.rmSync(tree, { recursive: true, force: true });
    fs.mkdirSync(tree, { mode: 0o700 });
    this.git(['update-ref', '--no-deref', 'HEAD', head]);
    this.git(['reset', '-q', '--hard', head], { tree });
    this.git(['merge', '-q', '--no-commit', '--no-ff', base], { tree, allowFailure: true });
    const conflicts = this.git(['diff', '--name-only', '-z', '--diff-filter=U'], { tree }).split('\0').filter(f => f && !f.startsWith(ticketRoot + '/'));
    fs.rmSync(path.join(this.gitDir, 'MERGE_HEAD'), { force: true });
    this.handOver(tree, owner);
    return conflicts;
  }

  /**
   * Commits the work tree. Ticket files always come from the base commit plus
   * the executor's own change, so an agent cannot mark its own ticket done.
   * New ticket files are kept: some tickets ask for follow-up tickets.
   */
  public commit(options: { base: string; parents: string[]; ticketRoot: string; ticket: { from: string; to: string; markdown: string }; message: string }): { sha: string; files: string[] } {
    const tree = this.tree('work'), { base, ticketRoot, ticket } = options;
    // Without the old index, Git reads every file again instead of trusting sizes and whole-second times.
    fs.rmSync(path.join(this.gitDir, 'index'), { force: true });
    this.git(['read-tree', options.parents[0]]);
    this.git(['add', '-A', '--', '.'], { tree });
    // A merge can bring in files that are tracked although an ignore rule matches them; 'add' would drop those.
    for (const parent of options.parents.slice(1)) this.git(['update-index', '-z', '--add', '--remove', '--stdin'], { tree, input: this.git(['ls-tree', '-r', '-z', '--name-only', parent]) });
    const existing = new Set(this.list(base, ticketRoot).map(f => path.posix.basename(f).toLowerCase()));
    const added = this.git(['ls-files', '-s', '-z', '--', ticketRoot + '/'], { tree }).split('\0').map(l => /^100(?:644|755) ([a-f0-9]+) 0\t(.+\.md)$/s.exec(l)).filter((m): m is RegExpExecArray => !!m && !existing.has(path.posix.basename(m[2]).toLowerCase())).slice(0, MAX_NEW_TICKETS);
    this.git(['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', ticketRoot], { tree });
    this.git(['read-tree', '--prefix=' + ticketRoot + '/', base + ':' + ticketRoot]);
    if (added.length) this.git(['update-index', '-z', '--add', '--index-info'], { tree, input: added.map(m => '100644 ' + m[1] + '\t' + m[2] + '\0').join('') });
    const files = this.git(['diff', '--cached', '--name-only', '--no-renames', '-z', base, '--']).split('\0').filter(Boolean);
    if (!files.length) return { sha: '', files };
    const blob = this.git(['hash-object', '-w', '--stdin'], { input: ticket.markdown }).trim();
    this.git(['update-index', '--force-remove', '--', ticket.from], { tree });
    this.git(['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + ticket.to]);
    const written = this.git(['write-tree']).trim();
    const sha = this.git(['commit-tree', written, ...options.parents.flatMap(p => ['-p', p]), '-F', '-'], { input: options.message }).trim();
    if (!SHA.test(sha)) throw new Error('Unexpected commit');
    this.git(['update-ref', 'refs/factory/head', sha]); // Keeps the commit reachable across restarts.
    return { sha, files };
  }
  public diff(base: string, head: string, ticketRoot?: string): string {
    return this.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', base, head, '--', '.', ...(ticketRoot ? [':(exclude)' + ticketRoot] : [])]);
  }
  /** Ticket files in a commit whose names the base does not know in any column. */
  public newTickets(base: string, head: string, ticketRoot: string): string[] {
    const existing = new Set(this.list(base, ticketRoot).map(f => path.posix.basename(f).toLowerCase()));
    return this.list(head, ticketRoot).filter(f => !existing.has(path.posix.basename(f).toLowerCase()));
  }
  /** Identifies a change independent of the commit it sits on. */
  public patchId(base: string, head: string, ticketRoot: string): string {
    const tickets = this.newTickets(base, head, ticketRoot).map(f => this.git(['rev-parse', head + ':' + f]).trim() + ' ' + f);
    return [this.git(['patch-id', '--stable'], { input: this.diff(base, head, ticketRoot) }).trim().split(/\s/)[0], ...tickets].join('\n');
  }
  public hasConflictMarkers(sha: string, files: string[]): boolean {
    return files.some(f => /^(?:<<<<<<< |>>>>>>> )/m.test(this.git(['cat-file', 'blob', sha + ':' + f], { allowFailure: true })));
  }
  /** Ordinary push, never forced: a branch somebody else changed is left alone. */
  public push(sha: string, branch: string): void {
    if (!SHA.test(sha) || !/^factory\/[a-z0-9-]+$/.test(branch)) throw new Error('Invalid push target');
    this.git(['push', '-q', this.remote, sha + ':refs/heads/' + branch], { auth: true });
  }
  /** Fetches a branch a cloud session pushed and returns its commit. */
  public fetchCloud(branch: string): string {
    this.git(['fetch', '-q', '--no-tags', this.remote, '+refs/heads/' + branch + ':refs/factory/cloud'], { auth: true });
    return this.sha('refs/factory/cloud');
  }
  /** The newest commit on a job's exchange branches that the default branch does not have yet. */
  public latestCloudWork(branch: string, base: string): string | undefined {
    if (!/^factory\/[a-z0-9-]+$/.test(branch)) throw new Error('Invalid branch');
    const names = this.git(['ls-remote', this.remote, 'refs/heads/' + branch + '-cloud-*'], { auth: true }).split('\n').map(l => l.split('\t')[1]?.slice('refs/heads/'.length)).filter((n): n is string => !!n && /^factory\/[a-z0-9-]+$/.test(n));
    const work = names.map(n => this.fetchCloud(n)).filter(tip => !this.contains(base, tip)).map(tip => ({ tip, at: Number(this.git(['log', '-1', '--format=%ct', tip])) }));
    return work.sort((a, b) => b.at - a.at)[0]?.tip;
  }
  public contains(sha: string, ancestor: string): boolean { return this.mergeBaseOf(sha, ancestor) === ancestor; }
  public mergeBaseOf(a: string, b: string): string { return this.git(['merge-base', a, b], { allowFailure: true }).trim().split('\n')[0]; }
  /** An empty directory for a session that does not work on local files. */
  public empty(owner: RunAs): string {
    const tree = this.tree('work');
    fs.rmSync(tree, { recursive: true, force: true });
    fs.mkdirSync(tree, { mode: 0o700 });
    this.handOver(tree, owner);
    return tree;
  }
  /** Removes the exchange branches of a finished job. Only this job's own names can match. */
  public removeCloudBranches(branch: string): void {
    if (!/^factory\/[a-z0-9-]+$/.test(branch)) throw new Error('Invalid branch');
    const refs = this.git(['ls-remote', '--heads', this.remote, 'refs/heads/' + branch + '-cloud-*'], { auth: true }).split('\n').map(l => l.split('\t')[1]).filter(Boolean);
    if (refs.length) this.git(['push', '-q', this.remote, ...refs.map(r => ':' + r)], { auth: true });
  }
  public remove(): void { fs.rmSync(this.root, { recursive: true, force: true }); }
}

/** Runs one configured project command as the unprivileged runner account. */
export function runCommand(argv: string[], cwd: string, as: RunAs, timeoutMinutes: number, signal?: AbortSignal): Promise<CommandResult> {
  return new Promise(resolve => {
    let output = '', reason = '', settled = false;
    const mark = runMark();
    const child = cp.spawn(argv[0], argv.slice(1), {
      cwd, env: { ...runnerEnvironment(as.home, as.path), ...mark }, stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...(as.uid === undefined ? {} : { uid: as.uid, gid: as.gid })
    });
    const stop = (why: string) => { reason = why; if (child.pid) killGroup(child.pid); };
    const timer = setTimeout(() => stop('The command exceeded its time limit.'), timeoutMinutes * 60000);
    const abort = () => stop('The executor stopped.');
    signal?.addEventListener('abort', abort, { once: true });
    const append = (d: Buffer) => { output = (output + d.toString('utf8')).slice(-20000); };
    child.stdout!.on('data', append);
    child.stderr!.on('data', append);
    const finish = (code: number, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (child.pid) killGroup(child.pid);
      killLeftovers(mark, as);
      resolve({ exitCode: code, output: (output + (extra || reason ? '\n' + (extra || reason) : '')).trim() });
    };
    child.once('error', e => finish(127, e.message));
    // 'exit' rather than 'close': a background process holding the pipe must not hang the job.
    child.once('exit', code => setTimeout(() => finish(reason ? 124 : code ?? 1), 50));
  });
}
