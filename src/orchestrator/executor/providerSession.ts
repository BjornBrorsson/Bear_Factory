import * as cp from 'child_process';
import * as fs from 'fs';
import type { SessionUsage } from './jobStore';

/**
 * Starts one real CLI session and reads its documented JSON event stream.
 * Codex:       https://learn.chatgpt.com/docs/non-interactive-mode.md
 * Claude Code: https://code.claude.com/docs/en/headless.md
 */
export interface SessionProvider {
  /** Agent name used on tickets, for example codex or claude-code. */
  id: string;
  kind: 'codex' | 'claude';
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
  /** Row name in the capacity snapshot. */
  capacityName: string;
  maxUsedPercent?: number;
}
export type SessionAccess = 'write' | 'read-only';
export interface SessionRequest { provider: SessionProvider; cwd: string; prompt: string; access: SessionAccess; resumeSessionId?: string; }
export interface SessionProgress { sessionId: string | null; lastMessage?: string; usage?: SessionUsage; }
export interface SessionResult extends SessionProgress { ok: boolean; text: string; error?: string; limitReached: boolean; }

/** Names that cannot carry an API key or change how the CLI is billed. */
export const PASSED_SETTINGS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const MAX_LINE = 8 * 1024 * 1024;
const SESSION_ID = /^[A-Za-z0-9_-]{8,100}$/;

export function sessionArgs(provider: SessionProvider, access: SessionAccess, resumeSessionId?: string): string[] {
  if (resumeSessionId !== undefined && !SESSION_ID.test(resumeSessionId)) throw new Error('Invalid session ID');
  const extra = provider.extraArgs || [];
  if (provider.kind === 'codex') {
    return ['exec', '--json', '--skip-git-repo-check', '--sandbox', access === 'write' ? 'workspace-write' : 'read-only',
      // Never fall back from the subscription login to a billed API key.
      '-c', 'forced_login_method="chatgpt"', '--model', provider.model, ...extra, ...(resumeSessionId ? ['resume', resumeSessionId] : []), '-'];
  }
  return ['-p', '--output-format', 'stream-json', '--verbose', '--model', provider.model,
    // Hooks and MCP servers committed to the repository must not run with this account's login.
    '--setting-sources', 'user', '--strict-mcp-config',
    ...(access === 'write' ? ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'] : ['--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep']),
    ...extra, ...(resumeSessionId ? ['--resume', resumeSessionId] : [])];
}

/** Turns provider events into one progress view. Exported for tests against recorded streams. */
export class SessionEventReader {
  public sessionId: string | null = null;
  public text = '';
  public finished = false;
  public error?: string;
  public limitReached = false;
  public usage?: SessionUsage;
  constructor(private readonly kind: SessionProvider['kind']) {}

  private identify(id: unknown): void {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return;
    if (this.sessionId && this.sessionId !== id) { this.error = 'The provider changed session ID during the run.'; return; }
    this.sessionId = id;
  }
  private setUsage(u: any): void {
    if (!u) return;
    const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    this.usage = {
      inputTokens: n(u.input_tokens) + (this.kind === 'claude' ? n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) : 0),
      outputTokens: n(u.output_tokens)
    };
  }
  private fail(message: unknown): void {
    this.error = (typeof message === 'string' && message ? message : 'The provider reported a failed run.').slice(0, 1000);
    if (/usage limit|rate.?limit|quota|session limit|credits? (?:required|exhausted)/i.test(this.error)) this.limitReached = true;
  }
  public line(raw: string): void {
    let e: any;
    try { e = JSON.parse(raw); } catch { return; }
    if (!e || typeof e !== 'object') return;
    if (this.kind === 'codex') {
      if (e.type === 'thread.started') this.identify(e.thread_id);
      else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') this.text = e.item.text;
      else if (e.type === 'turn.completed') { this.finished = true; this.setUsage(e.usage); }
      else if (e.type === 'turn.failed') this.fail(e.error?.message);
      // A stream-level error may be a reconnect notice; turn.failed or the exit code decides the outcome.
      else if (e.type === 'error' && /usage limit|quota/i.test(String(e.message))) this.fail(e.message);
      return;
    }
    // Events of nested agents carry the parent session's ID, so every event can confirm it.
    this.identify(e.session_id);
    if (e.type === 'assistant' && e.parent_tool_use_id == null && Array.isArray(e.message?.content)) {
      const text = e.message.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n').trim();
      if (text) this.text = text;
    } else if (e.type === 'rate_limit_event') {
      const info = e.rate_limit_info || {};
      if (info.status === 'rejected' || info.isUsingOverage === true || info.errorCode === 'credits_required') { this.limitReached = true; this.error = 'The included usage limit was reached.'; }
    } else if (e.type === 'result') {
      this.setUsage(e.usage);
      if (e.is_error === true || e.subtype !== 'success') this.fail(typeof e.result === 'string' ? e.result : e.subtype);
      else { this.finished = true; if (typeof e.result === 'string' && e.result) this.text = e.result; }
    }
  }
}

/** Kernel start time of a process, or undefined when it is gone. Linux only. */
export function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : fields[19];
  } catch { return undefined; }
}
export function killGroup(pid: number): void { try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ } }

/** Clean environment: no executor secrets and no API keys that could switch the CLI to paid billing. */
export function runnerEnvironment(home: string, searchPath?: string): NodeJS.ProcessEnv {
  return { HOME: home, PATH: searchPath || home + '/.local/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', CI: 'true' };
}

export function runProviderSession(request: SessionRequest, onStart: (pid: number) => void, onProgress: (p: SessionProgress) => void, signal?: AbortSignal): Promise<SessionResult> {
  const { provider } = request, reader = new SessionEventReader(provider.kind);
  return new Promise(resolve => {
    let settled = false, timedOut = false, aborted = false, buffer = '', stderr = '';
    const progress = (): SessionProgress => ({ sessionId: reader.sessionId, lastMessage: reader.text.slice(0, 2000) || undefined, usage: reader.usage });
    const child = cp.spawn(provider.executable, sessionArgs(provider, request.access, request.resumeSessionId), {
      cwd: request.cwd, env: { ...runnerEnvironment(provider.home, provider.path), ...provider.environment }, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
      ...(provider.uid === undefined ? {} : { uid: provider.uid, gid: provider.gid })
    });
    const stop = () => { if (child.pid) killGroup(child.pid); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, (provider.timeoutMinutes ?? 45) * 60000);
    const abort = () => { aborted = true; stop(); };
    signal?.addEventListener('abort', abort, { once: true });
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (buffer) reader.line(buffer);
      stop(); // Nothing the agent left running may touch the workspace while it is being checked.
      let error = spawnError || reader.error;
      if (aborted) error = 'The executor stopped while the session was running.';
      else if (timedOut) error = 'The session exceeded its time limit.';
      else if (!error && code !== 0) error = 'The provider CLI exited with code ' + code + '. ' + stderr.trim().slice(-500);
      else if (!error && !reader.finished) error = 'The provider CLI ended without reporting a completed turn.';
      else if (!error && !reader.sessionId) error = 'The provider did not report a session ID.';
      resolve({ ...progress(), ok: !error, text: reader.text, error, limitReached: reader.limitReached });
    };
    child.once('error', e => finish(null, 'The provider CLI could not start: ' + e.message));
    child.once('close', code => finish(code));
    child.stderr!.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) { reader.line(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
      if (buffer.length > MAX_LINE) { reader.error = 'The provider sent an oversized event.'; stop(); }
      // Stop before included usage turns into paid usage.
      if (reader.limitReached) stop();
      onProgress(progress());
    });
    child.stdin!.on('error', () => { /* The exit code reports the failure. */ });
    child.stdin!.end(request.prompt);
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
