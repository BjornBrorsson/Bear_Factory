import * as cp from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';
import { ManagedProcessAdapter } from './managedProcessAdapter';
import { AdapterCapabilities, AttemptContext, ExecutionEvent } from './types';

const execFile = promisify(cp.execFile);

/**
 * Explicit local Devin CLI, with no automatic fallback to cloud or adaptive/paid models.
 * A caller must first verify the configured model and account entitlement. The adapter
 * does not claim that a monetary cap can be enforced by an opaque CLI.
 */
export function devinLocalArgs(model: string, objective: string): string[] {
  if (!model || !/^[A-Za-z0-9._:-]+$/.test(model) || model.toLowerCase() === 'adaptive' || /ultrafast|lightning|priority|fusion/i.test(model)) {
    throw new Error('An explicit verified local model ID is required; adaptive/ultrafast is not allowed');
  }
  if (!objective.trim()) throw new Error('Missing ticket objective');
  return ['--process-model', 'in-process', '--model', model, '--permission-mode', 'accept-edits', '-p', objective];
}

export function hasFreeModel(catalog: unknown, model: string): boolean {
  if (!catalog || typeof catalog !== 'object') return false;
  const row = catalog as Record<string, unknown>;
  if (row.model_uid === model) return row.cost_tier === 'Free';
  return Object.values(row).some(value => hasFreeModel(value, model));
}

export class DevinCliAdapter extends ManagedProcessAdapter {
  constructor(private readonly devinExecutable = 'devin', private readonly verifiedModel?: string, private readonly explicitlyTrustedFixture?: string) {
    super('devin-cli', 'devin-cli', {
      executable: devinExecutable,
      argsTemplate: [],
      timeoutMs: 5 * 60 * 1000
    });
  }

  public async probe(): Promise<AdapterCapabilities> {
    let installed = false, version: string | undefined;
    try {
      const result = await execFile(this.devinExecutable, ['--version'], { timeout: 5000, windowsHide: true });
      installed = true; version = result.stdout.trim().split(/\r?\n/)[0];
    } catch { /* Missing/unsupported executable is not eligible. */ }
    return {
      tier: 'managed', installed, version, supportsStructuredOutput: false,
      supportsResumableSessions: false, supportsTokenReporting: false, supportsCostLimits: false,
      supportsModelSelection: true, supportsNetworkRestrictions: false, supportsToolWhitelisting: false,
      notes: 'Local CLI only; account/model entitlement requires verification before dispatch.'
    };
  }

  public async start(context: AttemptContext, onEvent?: (event: ExecutionEvent) => void): Promise<{ pid?: number; executionId: string }> {
    if (!this.verifiedModel || (context.model && context.model !== this.verifiedModel)) throw new Error('No matching verified Devin model is configured');
    const args = devinLocalArgs(this.verifiedModel, context.objective);
    // Only the caller-created and explicitly approved synthetic fixture can opt in to CLI script mode.
    if (this.explicitlyTrustedFixture) {
      if (fs.realpathSync(this.explicitlyTrustedFixture) !== fs.realpathSync(context.workspaceRoot)) throw new Error('Fixture trust does not match the execution root');
      args.splice(0, 0, '--respect-workspace-trust', 'false');
    }
    // Re-check the account's live catalog on every supervised dispatch. No guess or fallback.
    const result = await execFile(this.devinExecutable, ['models', 'list', '--format', 'json', '--process-model', 'in-process'], { timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    const catalog = JSON.parse(result.stdout);
    if (!hasFreeModel(catalog, this.verifiedModel)) throw new Error('Configured model is not explicitly Free in the current account catalog');
    return this.startWithArgs(context, args, onEvent);
  }
}
