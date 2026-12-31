import * as fs from 'fs';
import * as path from 'path';
import type { SessionAccess, SessionProvider } from './providerSession';
import { SessionEventReader } from './sessionEvents';

/**
 * Drives one Devin turn over the Agent Client Protocol (https://agentclientprotocol.com):
 * `devin acp` for a local session and `devin acp --cloud` for a Devin Cloud session.
 * The CLI keeps its own login; no API key is involved.
 */
export interface AcpTurn {
  provider: SessionProvider;
  access: SessionAccess;
  cwd: string;
  prompt: string;
  resumeSessionId?: string;
  /** owner/name. A cloud session works on its own clone of it. */
  repository?: string;
}
type Message = Record<string, any>;
const PROTOCOL_VERSION = 1;

/**
 * Decides one permission request. The CLI reports the exact rule it wants, such as
 * Write(/some/directory). Its own sandbox does not apply over ACP, so writes outside
 * the workspace are refused here. A shell command is reported only by its program, as in
 * Exec(printf), so the boundary that holds is `confine` in the provider settings.
 */
export function permits(rule: unknown, access: SessionAccess, cwd: string, home: string): boolean {
  const match = typeof rule === 'string' ? /^([\w-]+)(?:\(([\s\S]*)\))?$/.exec(rule) : null;
  if (!match || access !== 'write') return false;
  const target = (match[2] || '').replace(/\/\*+$/, '');
  const resolved = path.resolve(cwd, target.replace(/^~(?=\/|$)/, home));
  const inside = (root: string) => resolved === root || resolved.startsWith(root + path.sep);
  if (match[1] === 'Write' || match[1] === 'Edit') return target !== '' && (inside(cwd) || inside('/tmp'));
  if (match[1] === 'Read') return target !== '' && (inside(cwd) || !inside(home) && !(home + path.sep).startsWith(resolved.replace(/\/$/, '') + path.sep));
  return match[1] === 'Exec' || match[1] === 'Fetch';
}

export class AcpReader extends SessionEventReader {
  private nextId = 1;
  private readonly pending = new Map<number, (result: any) => Message[]>();
  private prompting = false;
  private freshMessage = true;
  /** Last state reported by a cloud session. The prompt can be answered before the work has settled. */
  private cloudState?: string;
  private readonly cwd: string;

  constructor(private readonly turn: AcpTurn) {
    super(turn.provider.kind);
    let real = turn.cwd;
    try { real = fs.realpathSync(turn.cwd); } catch { /* The spawn reports a missing directory. */ }
    this.cwd = real;
  }
  /** True once nothing more is expected from this turn except a late message. */
  public get settled(): boolean { return !!this.error || this.finished && (!this.cloud || this.cloudState !== undefined && this.cloudState !== 'working'); }
  private get cloud(): boolean { return this.turn.provider.kind === 'devin-cloud'; }

  private call(method: string, params: unknown, then: (result: any) => Message[]): Message {
    const id = this.nextId++;
    this.pending.set(id, then);
    return { jsonrpc: '2.0', id, method, params };
  }
  public begin(): Message[] {
    return [this.call('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, result => {
      if (result?.protocolVersion !== PROTOCOL_VERSION) return this.stop('The provider speaks another protocol version.');
      const resume = this.turn.resumeSessionId;
      if (!resume) return [this.call('session/new', { cwd: this.cwd, mcpServers: [] }, r => { this.identify(r?.sessionId); return this.sessionId ? this.configure(r) : this.stop('The provider did not report a session ID.'); })];
      if (result.agentCapabilities?.loadSession !== true) return this.stop('The provider cannot resume a session.');
      this.identify(resume);
      return [this.call('session/load', { sessionId: resume, cwd: this.cwd, mcpServers: [] }, r => this.configure(r))];
    })];
  }
  /** Sets each required option and reads it back, so work never starts on another model or repository. */
  private configure(session: any): Message[] {
    const wanted: [string, string][] = Object.entries(this.turn.provider.sessionOptions || {});
    if (this.cloud && !this.turn.resumeSessionId) wanted.unshift(['repos', this.turn.repository || '']);
    let known: any[] = Array.isArray(session?.configOptions) ? session.configOptions : [];
    const next = (): Message[] => {
      const option = wanted.shift();
      if (!option) return this.begun();
      const [configId, name] = option, current = known.find(o => o?.id === configId);
      if (!current) return this.stop(configId === 'repos' ? 'The provider offers no repository choice for this account.' : 'The provider has no session option ' + configId + '.');
      const offered: any[] = Array.isArray(current.options) ? current.options.flatMap((o: any) => Array.isArray(o?.options) ? o.options : [o]) : [];
      const choice = offered.find(o => [o?.value, o?.name].some(v => typeof v === 'string' && v.toLowerCase() === name.toLowerCase()));
      if (!choice && configId === 'repos') return this.stop('This Devin account cannot reach the repository ' + name + '.');
      const value = choice?.value ?? name, isSet = (v: unknown) => Array.isArray(v) ? v.length === 1 && v[0] === value : v === value;
      if (isSet(current.currentValue)) return next();
      return [this.call('session/set_config_option', { sessionId: this.sessionId, configId, value }, r => {
        if (Array.isArray(r?.configOptions)) known = r.configOptions;
        const set = known.find(o => o?.id === configId)?.currentValue;
        return isSet(set) ? next() : this.stop('The provider did not accept ' + configId + ' = ' + value + '.');
      })];
    };
    // Reviews run in the mode that never edits. Permission requests are refused as well.
    if (!this.cloud && this.turn.access === 'read-only') return [this.call('session/set_mode', { sessionId: this.sessionId, modeId: 'ask' }, next)];
    return next();
  }
  private begun(): Message[] {
    // Loading a session replays its history first; only what follows belongs to this turn.
    this.prompting = true;
    this.text = '';
    return [this.call('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: this.turn.prompt }] }, r => {
      if (r?.usage) this.setUsage({ input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens });
      if (r?.stopReason === 'end_turn') this.finished = true;
      else this.fail('The provider stopped the turn: ' + String(r?.stopReason));
      return [];
    })];
  }
  private stop(reason: string): Message[] { this.fail(reason); return []; }
  public cancel(): Message[] { return this.prompting && !this.finished ? [{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } }] : []; }

  /** Handles one line and returns the messages to send back. */
  public handle(raw: string): Message[] {
    let m: Message;
    try { m = JSON.parse(raw); } catch { return []; }
    if (!m || typeof m !== 'object') return [];
    if (m.method === undefined) {
      const then = this.pending.get(m.id);
      if (!then) return [];
      this.pending.delete(m.id);
      if (m.error) return this.stop([m.error.message, typeof m.error.data === 'string' ? m.error.data : m.error.data?.message ?? m.error.data?.details].filter(v => typeof v === 'string' && v).join(': '));
      return then(m.result);
    }
    if (m.method === 'session/update') { this.update(m.params); return []; }
    if (m.id === undefined) return [];
    if (m.method !== 'session/request_permission') return [{ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported' } }];
    const options: any[] = Array.isArray(m.params?.options) ? m.params.options : [];
    const allowed = permits(m.params?.toolCall?._meta?.['cognition.ai/permissionRule'], this.turn.access, this.cwd, this.turn.provider.home);
    // Only one-time answers, so an agent cannot widen its own rights for later calls.
    const choice = options.find(o => o?.kind === (allowed ? 'allow_once' : 'reject_once'));
    return [{ jsonrpc: '2.0', id: m.id, result: { outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' } } }];
  }
  private update(params: any): void {
    const u = params?.update, meta = u?._meta || {};
    const overage = [params?._meta, meta].map(m => m?.['cognition.ai/session']?.['cognition.ai/overageDollars'] ?? m?.['cognition.ai/overageDollars']).find(v => typeof v === 'number' && v > 0);
    if (overage) { this.error = 'The session went past the included usage.'; this.limitReached = true; return; }
    if (!this.prompting || !u || params.sessionId !== this.sessionId) return;
    if (u.sessionUpdate === 'agent_message_chunk') {
      if (typeof u.content?.text !== 'string') return;
      this.text = (this.freshMessage ? '' : this.text) + u.content.text;
      this.freshMessage = false;
    } else if (typeof meta['cognition.ai/statusEnum'] === 'string') this.cloudState = meta['cognition.ai/statusEnum'];
    else if (u.sessionUpdate === 'tool_call') this.freshMessage = true;
  }
}
