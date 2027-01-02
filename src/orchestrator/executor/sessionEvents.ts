import type { SessionUsage } from './jobStore';

export type ProviderKind = 'codex' | 'claude' | 'antigravity' | 'devin' | 'devin-cloud';
export const PROVIDER_KINDS: readonly ProviderKind[] = ['codex', 'claude', 'antigravity', 'devin', 'devin-cloud'];
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,99}$/;

/** Turns provider events into one progress view. Exported for tests against recorded streams. */
export class SessionEventReader {
  public sessionId: string | null = null;
  public text = '';
  public finished = false;
  public error?: string;
  public limitReached = false;
  public usage?: SessionUsage;
  private step?: number;
  constructor(private readonly kind: ProviderKind) {}

  protected identify(id: unknown): void {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return;
    if (this.sessionId && this.sessionId !== id) { this.error = 'The provider changed session ID during the run.'; return; }
    this.sessionId = id;
  }
  protected setUsage(u: any): void {
    if (!u) return;
    const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    this.usage = {
      inputTokens: n(u.input_tokens) + (this.kind === 'claude' ? n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) : 0),
      outputTokens: n(u.output_tokens)
    };
  }
  protected fail(message: unknown): void {
    this.error = (typeof message === 'string' && message ? message : 'The provider reported a failed run.').slice(0, 1000);
    if (/usage limit|rate.?limit|quota|out of credits|session limit|credits? (?:required|exhausted)/i.test(this.error)) this.limitReached = true;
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
    if (this.kind === 'antigravity') {
      const step = e.step_update, result = e.result;
      this.identify(e.conversation_id ?? step?.conversation_id ?? result?.conversation_id);
      if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        this.text = (step.step_index === this.step ? this.text : '') + step.text_delta;
        this.step = step.step_index;
      } else if (e.event === 'result') {
        this.setUsage(result?.usage);
        if (result?.status !== 'SUCCESS') this.fail(result?.error || result?.status);
        else { this.finished = true; if (typeof result.response === 'string' && result.response) this.text = result.response; }
      }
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
