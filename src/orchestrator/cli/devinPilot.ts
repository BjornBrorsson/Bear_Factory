import * as fs from 'fs';
import * as path from 'path';
import { DevinCliAdapter } from '../adapters/devinCliAdapter';

export interface DevinPilotResult {
  status: 'verified' | 'failed';
  model: string;
  artifact: string;
  outputVerified: boolean;
  exitCode?: number;
  elapsedMs: number;
  reason?: string;
}

/** One synthetic, local, no-publish proof of the paid account's explicitly free model. */
export async function runDevinPilot(root: string, executable: string, model: string): Promise<DevinPilotResult> {
  const started = Date.now();
  const work = fs.mkdtempSync(path.join(root, 'factory-worker-pilot-'));
  const artifact = path.join(work, 'greeting.txt');
  fs.writeFileSync(artifact, 'factory:pending\n', { encoding: 'utf8', mode: 0o600 });
  const adapter = new DevinCliAdapter(executable, model, work);
  const base = { model, artifact, elapsedMs: 0 };
  try {
    const launched = await adapter.start({
      ticketId: 'DEMO-WORKER',
      attemptId: path.basename(work),
      objective: 'This is a synthetic local integration test. Change greeting.txt so its sole line is factory:ready. Only edit this file. No network browsing, subagents, model changes, command execution, commits, pushes, or external services. Stop after the edit.',
      workspaceRoot: work,
      targetFiles: ['greeting.txt'],
      role: 'worker',
      model
    });
    const result = await adapter.collectResult(launched.executionId);
    const correct = fs.readFileSync(artifact, 'utf8').trim() === 'factory:ready';
    const extra = fs.readdirSync(work).filter(name => name !== 'greeting.txt');
    return { ...base, status: result.success && correct && extra.length === 0 ? 'verified' : 'failed', outputVerified: correct && extra.length === 0, exitCode: result.exitCode, elapsedMs: Date.now()-started,
      reason: !result.success ? (/untrusted workspace/i.test(result.errorMessage || '') ? 'Worker rejected untrusted fixture.' : /rate limit|quota/i.test(result.errorMessage || '') ? 'Worker rate or quota limited.' : /permission|approval/i.test(result.errorMessage || '') ? 'Worker requested unavailable interactive permission.' : 'Worker returned nonzero exit; see private session logs.') : !correct ? 'Expected file contents not produced.' : extra.length ? 'Unexpected files in fixture.' : undefined };
  } catch {
    return { ...base, status: 'failed', outputVerified: false, elapsedMs: Date.now()-started, reason: 'Adapter refused or failed before producing verified output. Check private CLI authentication/model/workspace trust.' };
  }
}
