import * as cp from 'child_process';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import type { SessionUsage } from './jobStore';
import { AcpReader } from './acpSession';
import { ProviderKind, SESSION_ID, SessionEventReader } from './sessionEvents';

/**
 * Starts one real CLI session and reads its documented JSON event stream.
 * Codex:       https://learn.chatgpt.com/docs/non-interactive-mode.md
 * Claude Code: https://code.claude.com/docs/en/headless.md
 * Antigravity: https://antigravity.google/docs/cli/headless.md
 * Devin:       https://docs.devin.ai/cli/reference/commands.md (see acpSession.ts)
 */
export interface SessionProvider {
  /** Agent name used on tickets, for example codex or claude-code. */
  id: string;
  kind: ProviderKind;
  executable: string;
  model: string;
  home: string;
  /** Unprivileged account that owns this provider's login. Required when the executor runs as root. */
  uid?: number;
  gid?: number;
  path?: string;
  /** Extra settings such as a proxy or CODEX_HOME. Only the names in PASSED_SETTINGS are accepted. */
  environment?: Record<string, string>;
  extraArgs?: string[];
  timeoutMinutes?: number;
  /** Devin only: session options that must be set and confirmed before the prompt, such as a model that costs no quota. */
  sessionOptions?: Record<string, string>;
  /**
   * Runs the CLI in a bubblewrap mount namespace where only the workspace, /tmp and these paths can be written.
   * List the directories in which the CLI keeps its sessions and login. A review gets a read-only workspace.
   */
  confine?: { executable: string; writable: string[]; /** Paths inside those directories that stay read-only, such as the CLI's own program files. */ readOnly?: string[] };
  /** Row name in the capacity snapshot. Providers with the same row share one allowance and never run at the same time. */
  capacityName: string;
  maxUsedPercent?: number;
}
export type SessionAccess = 'write' | 'read-only';
export interface SessionRequest { provider: SessionProvider; cwd: string; prompt: string; access: SessionAccess; resumeSessionId?: string; repository?: string; }
export interface SessionProgress { sessionId: string | null; lastMessage?: string; usage?: SessionUsage; }
export interface SessionResult extends SessionProgress { ok: boolean; text: string; error?: string; limitReached: boolean;
  /** The process was killed from outside, the time limit ended, or the line to a cloud session broke. Says nothing about the agent's work; the session itself can go on. */
  cutOff?: boolean; }

/** Names that cannot carry an API key or change how the CLI is billed. */
export const PASSED_SETTINGS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const MAX_LINE = 8 * 1024 * 1024;

export function sessionArgs(provider: SessionProvider, access: SessionAccess, resumeSessionId?: string): string[] {
  if (resumeSessionId !== undefined && !SESSION_ID.test(resumeSessionId)) throw new Error('Invalid session ID');
  const extra = provider.extraArgs || [];
  if (provider.kind === 'codex') {
    return ['exec', '--json', '--skip-git-repo-check', '--sandbox', access === 'write' ? 'workspace-write' : 'read-only',
      // Never fall back from the subscription login to a billed API key.
      '-c', 'forced_login_method="chatgpt"', '--model', provider.model, ...extra, ...(resumeSessionId ? ['resume', resumeSessionId] : []), '-'];
  }
  if (provider.kind === 'antigravity') {
    // The option stops the CLI from spending purchased credits once the included quota is used up.
    return ['--no-server', '--sandbox', '--model', provider.model, '--settings', '{"useG1Credits":false}', '--input-format', 'stream-json', '--output-format', 'stream-json',
      // Without this, anything that needs approval is refused, which is what a review wants.
      ...(access === 'write' ? ['--dangerously-skip-permissions'] : []), ...extra, ...(resumeSessionId ? ['--conversation', resumeSessionId] : [])];
  }
  if (provider.kind === 'devin') return ['acp', '--process-model', 'in-process', '--model', provider.model, ...extra];
  if (provider.kind === 'devin-cloud') return ['acp', '--cloud', ...extra];
  return ['-p', '--output-format', 'stream-json', '--verbose', '--model', provider.model,
    // Hooks and MCP servers committed to the repository must not run with this account's login.
    '--setting-sources', 'user', '--strict-mcp-config',
    ...(access === 'write' ? ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'] : ['--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep']),
    ...extra, ...(resumeSessionId ? ['--resume', resumeSessionId] : [])];
}

/** The operating system enforces this boundary, whatever a shell command inside the session looks like. */
export function confinedCommand(provider: SessionProvider, access: SessionAccess, cwd: string, args: string[]): [string, string[]] {
  if (!provider.confine) return [provider.executable, args];
  return [provider.confine.executable, ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', '/tmp', '/tmp',
    ...provider.confine.writable.flatMap(p => ['--bind-try', p, p]), ...(provider.confine.readOnly || []).flatMap(p => ['--ro-bind-try', p, p]), access === 'write' ? '--bind' : '--ro-bind', cwd, cwd, '--chdir', cwd, '--', provider.executable, ...args]];
}

/** Kernel start time of a process, or undefined when it is gone. Linux only. */
export function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : fields[19];
  } catch { return undefined; }
}
export function killGroup(pid: number): void { try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ } }

const RUN_MARK = 'FACTORY_RUN';
/** Marks everything that one session or command starts, so that it can be found again at the end. */
export function runMark(): NodeJS.ProcessEnv { return { [RUN_MARK]: randomUUID() }; }
/**
 * Ends the marked processes that left their process group, such as a test started in the background.
 * Runs as the account that started them, because only that account can read their environment.
 */
export function killLeftovers(mark: NodeJS.ProcessEnv, as: { uid?: number; gid?: number }): void {
  if (process.platform !== 'linux') return;
  const script = 'for n in 1 2 3; do p=$(grep -lzxF "$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); [ -n "$p" ] || exit 0; kill -9 $p 2>/dev/null; done';
  cp.spawnSync('/bin/sh', ['-c', script, 'sh', RUN_MARK + '=' + mark[RUN_MARK]], {
    cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 20000, ...(as.uid === undefined ? {} : { uid: as.uid, gid: as.gid })
  });
}

/** Clean environment: no executor secrets and no API keys that could switch the CLI to paid billing. */
export function runnerEnvironment(home: string, searchPath?: string): NodeJS.ProcessEnv {
  return { HOME: home, PATH: searchPath || home + '/.local/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', CI: 'true' };
}

export function runProviderSession(request: SessionRequest, onStart: (pid: number) => void, onProgress: (p: SessionProgress) => void, signal?: AbortSignal): Promise<SessionResult> {
  const { provider } = request, acp = provider.kind === 'devin' || provider.kind === 'devin-cloud' ? new AcpReader(request) : undefined;
  const reader = acp || new SessionEventReader(provider.kind);
  return new Promise(resolve => {
    let settled = false, timedOut = false, aborted = false, buffer = '', stderr = '';
    const progress = (): SessionProgress => ({ sessionId: reader.sessionId, lastMessage: reader.text.slice(0, 2000) || undefined, usage: reader.usage });
    const [executable, args] = confinedCommand(provider, request.access, request.cwd, sessionArgs(provider, request.access, request.resumeSessionId));
    const mark = runMark();
    const child = cp.spawn(executable, args, {
      cwd: request.cwd, env: { ...runnerEnvironment(provider.home, provider.path), ...provider.environment, ...mark }, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
      ...(provider.uid === undefined ? {} : { uid: provider.uid, gid: provider.gid })
    });
    const kill = () => { if (child.pid) killGroup(child.pid); };
    const send = (messages: object[]) => { if (messages.length && child.stdin!.writable) child.stdin!.write(messages.map(m => JSON.stringify(m) + '\n').join('')); };
    let closing: NodeJS.Timeout | undefined, stopping = false;
    const stop = () => {
      if (!acp || settled) { kill(); return; }
      if (stopping) return;
      // Killing the relay alone would leave a cloud session running unobserved.
      stopping = true;
      send(acp.cancel());
      clearTimeout(closing);
      closing = setTimeout(kill, acp.sessionId ? 2000 : 0);
    };
    /** A finished turn ends the process. The cloud relay can deliver the last message after it reports the end. */
    const closeWhenQuiet = () => {
      if (!acp || stopping || !acp.finished && !acp.error) return;
      clearTimeout(closing);
      closing = setTimeout(() => { child.stdin!.end(); closing = setTimeout(kill, 5000); }, provider.kind !== 'devin-cloud' || acp.error ? 0 : !acp.settled ? 120000 : acp.text ? 3000 : 20000);
    };
    const receive = (line: string) => { if (acp) { send(acp.handle(line)); closeWhenQuiet(); } else reader.line(line); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, (provider.timeoutMinutes ?? 45) * 60000);
    const abort = () => { aborted = true; stop(); };
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (code: number | null, spawnError?: string, signalName?: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closing);
      signal?.removeEventListener('abort', abort);
      if (buffer) receive(buffer);
      kill();
      killLeftovers(mark, provider); // Nothing the agent left running may touch the workspace while it is being checked.
      let error = spawnError || reader.error;
      if (aborted) error = 'The executor stopped while the session was running.';
      else if (timedOut) error = 'The session exceeded its time limit.';
      else if (!error && code !== 0 && !(acp?.finished)) error = 'The provider CLI exited with code ' + code + '. ' + stderr.trim().slice(-500);
      else if (!error && !reader.finished) error = 'The provider CLI ended without reporting a completed turn.';
      else if (!error && !reader.sessionId) error = 'The provider did not report a session ID.';
      const killed = !!signalName && !stopping && !timedOut && !aborted && !reader.error && !reader.finished;
      const lineLost = provider.kind === 'devin-cloud' && !!reader.sessionId && /connection (?:was )?(?:lost|closed|reset)|closed by server/i.test(reader.error || '');
      if (killed) error = 'The provider CLI was stopped by ' + signalName + ', for example because memory ran out.';
      resolve({ ...progress(), ok: !error, text: reader.text, error, limitReached: reader.limitReached, cutOff: !aborted && !reader.limitReached && (timedOut || killed || lineLost) });
    };
    child.once('error', e => finish(null, 'The provider CLI could not start: ' + e.message));
    child.once('close', (code, signalName) => finish(code, undefined, signalName));
    child.stderr!.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) { receive(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
      if (buffer.length > MAX_LINE) { reader.error = 'The provider sent an oversized event.'; stop(); }
      // Stop before included usage turns into paid usage.
      if (reader.limitReached) stop();
      onProgress(progress());
    });
    child.stdin!.on('error', () => { /* The exit code reports the failure. */ });
    if (acp) send(acp.begin());
    else child.stdin!.end(provider.kind === 'antigravity' ? JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n' : request.prompt);
    if (child.pid) onStart(child.pid);
  });
}

/** Reads the last JSON object in an agent's final message. */
export function finalJson(text: string): any {
  const end = text.lastIndexOf('}');
  for (let start = text.lastIndexOf('{', end); start >= 0 && end >= 0; start = start > 0 ? text.lastIndexOf('{', start - 1) : -1) {
    try { const value = JSON.parse(text.slice(start, end + 1)); if (value && typeof value === 'object') return value; } catch { /* Try an earlier brace. */ }
  }
  return undefined;
}
