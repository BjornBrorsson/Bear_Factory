import * as fs from 'fs';
import * as path from 'path';
import { DirectTicketLaneConfig, validateDirectTicketLane } from '../dashboard/directTicketLane';
import { PASSED_SETTINGS, SessionProvider } from './providerSession';
import { PROVIDER_KINDS } from './sessionEvents';
import type { RunAs } from './workspace';

export interface ExecutorProject {
  /** Board name in the portfolio snapshot. */
  name: string;
  repository: string;
  /** Guards against a renamed or replaced repository. */
  repositoryId: number;
  ticketRoot: string;
  credentialFile: string;
  /** Providers allowed to work on this project, in order of preference. */
  providers: string[];
  /** Start routine tickets from the board's ready list without an assignment. */
  autoStart?: boolean;
  /** 'auto' merges once review and tests pass; 'owner' stops at a pull request. */
  merge: 'auto' | 'owner';
  mergeMethod?: 'squash' | 'merge' | 'rebase';
  /** Commands run in a clean checkout, as argument lists. */
  setup?: string[][];
  verify?: string[][];
  /** GitHub checks that must succeed. A CI-only project sets these and leaves verify empty. */
  requiredChecks?: string[];
  ciTimeoutMinutes?: number;
  commandTimeoutMinutes?: number;
  /** Extra instructions for agents working on this project. */
  contextFile?: string;
  allowPublicRepository?: boolean;
  allowWorkflowChanges?: boolean;
}
export interface ExecutorConfig {
  schemaVersion: 1;
  jobDirectory: string;
  workRoot: string;
  snapshotFile: string;
  capacityFile: string;
  capacityMaxAgeMinutes?: number;
  /** One-file summary of all jobs for the read-only API, which runs under another account. */
  executionSnapshotFile?: string;
  /** Where the REST and MCP service leaves start requests, and the account it runs as. */
  startRequests?: { directory: string; uid: number };
  /** Dashboard action records and publisher queue. */
  actionsRoot: string;
  directLane?: DirectTicketLaneConfig;
  /** Assignments made before this time are history and never start work. */
  acceptAssignmentsAfter: string;
  /** Take Auto requests that the existing Auto router has not resolved. Leave off while that router runs. */
  claimUnroutedAuto?: boolean;
  maxAttempts?: number;
  pollSeconds?: number;
  /** Agent processes on this machine at the same time; others wait their turn. Cloud sessions do not count. */
  maxLocalSessions?: number;
  /** Account for project commands. Defaults to the account of the implementing provider. */
  commandRunner?: RunAs;
  commitAuthor?: { name: string; email: string };
  providers: SessionProvider[];
  projects: ExecutorProject[];
}

const text = (v: unknown, max = 300): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\0\r\n]/.test(v);
const absolute = (v: unknown): v is string => text(v, 1000) && path.isAbsolute(v);
const commands = (v: unknown): boolean => v === undefined || Array.isArray(v) && v.length <= 20 && v.every(c => Array.isArray(c) && c.length > 0 && c.every(a => typeof a === 'string'));
const id = (v: unknown): boolean => v === undefined || Number.isSafeInteger(v) && (v as number) > 0;
const range = (v: unknown, min: number, max: number): boolean => v === undefined || typeof v === 'number' && v >= min && v <= max;

export function validateExecutorConfig(c: ExecutorConfig, runningAsRoot = process.getuid?.() === 0): ExecutorConfig {
  const check = (ok: unknown, what: string) => { if (!ok) throw new Error('Invalid executor config: ' + what); };
  check(c && c.schemaVersion === 1, 'schemaVersion');
  for (const key of ['jobDirectory', 'workRoot', 'snapshotFile', 'capacityFile', 'actionsRoot'] as const) check(absolute(c[key]), key);
  check(c.executionSnapshotFile === undefined || absolute(c.executionSnapshotFile) && path.dirname(c.executionSnapshotFile) !== c.jobDirectory, 'executionSnapshotFile');
  check(c.startRequests === undefined || absolute(c.startRequests.directory) && ![c.jobDirectory, c.workRoot, c.actionsRoot].includes(c.startRequests.directory) && Number.isSafeInteger(c.startRequests.uid) && c.startRequests.uid >= 0, 'startRequests');
  check(c.jobDirectory !== c.workRoot, 'jobDirectory and workRoot must differ');
  check(typeof c.acceptAssignmentsAfter === 'string' && Number.isFinite(Date.parse(c.acceptAssignmentsAfter)), 'acceptAssignmentsAfter');
  check(range(c.capacityMaxAgeMinutes, 1, 1440) && range(c.maxAttempts, 1, 10) && range(c.pollSeconds, 5, 3600) && range(c.maxLocalSessions, 1, 20), 'limits');
  if (c.directLane) validateDirectTicketLane(c.directLane);
  if (c.commitAuthor) check(text(c.commitAuthor.name) && text(c.commitAuthor.email), 'commitAuthor');
  if (c.commandRunner) check(absolute(c.commandRunner.home) && id(c.commandRunner.uid) && id(c.commandRunner.gid) && (!runningAsRoot || c.commandRunner.uid), 'commandRunner');
  check(Array.isArray(c.providers) && c.providers.length && new Set(c.providers.map(p => p.id)).size === c.providers.length, 'providers');
  for (const p of c.providers) {
    check(/^[a-z0-9-]{1,40}$/.test(p.id) && PROVIDER_KINDS.includes(p.kind) && absolute(p.executable) && absolute(p.home) && text(p.model) && text(p.capacityName), 'provider ' + p.id);
    check(id(p.uid) && id(p.gid) && range(p.maxUsedPercent, 0, 100) && range(p.timeoutMinutes, 1, 600), 'provider ' + p.id);
    check(p.extraArgs === undefined || Array.isArray(p.extraArgs) && p.extraArgs.every(a => typeof a === 'string'), 'provider arguments');
    check(p.sessionOptions === undefined || p.kind.startsWith('devin') && Object.entries(p.sessionOptions).every(([k, v]) => /^[a-z_]{1,40}$/.test(k) && k !== 'repos' && text(v)), 'sessionOptions of ' + p.id);
    check(p.confine === undefined || absolute(p.confine.executable) && [p.confine.writable, p.confine.readOnly ?? []].every(list => Array.isArray(list) && list.length <= 20 && list.every(w => absolute(w) && path.normalize(w) === w && w.startsWith(p.home + '/'))), 'confine of ' + p.id);
    // Neither CLI keeps shell commands inside the workspace or a review read-only by itself.
    check(!runningAsRoot || p.confine || p.kind !== 'devin' && p.kind !== 'antigravity', 'provider ' + p.id + ' needs confine');
    check(p.environment === undefined || Object.entries(p.environment).every(([k, v]) => PASSED_SETTINGS.includes(k) && text(v, 1000)), 'environment of ' + p.id);
    // An agent must never share the executor's account, which can read repository credentials.
    check(!runningAsRoot || p.uid !== undefined && p.gid !== undefined, 'provider ' + p.id + ' needs its own uid and gid');
  }
  check(Array.isArray(c.projects) && c.projects.length && c.projects.length <= 50, 'projects');
  check(new Set(c.projects.map(p => p.repository.toLowerCase())).size === c.projects.length, 'duplicate project');
  for (const p of c.projects) {
    check(text(p.name) && /^[\w.-]+\/[\w.-]+$/.test(p.repository) && Number.isSafeInteger(p.repositoryId) && absolute(p.credentialFile), 'project ' + p.name);
    check(typeof p.ticketRoot === 'string' && p.ticketRoot.split('/').every(s => /^[\w .-]+$/.test(s) && !s.startsWith('.')), 'ticketRoot of ' + p.name);
    check(Array.isArray(p.providers) && p.providers.length && p.providers.every(x => c.providers.some(y => y.id === x)), 'providers of ' + p.name);
    // A cloud session works on its own clone and pushes a branch, so it cannot review an unpublished change.
    check(p.providers.some(x => c.providers.find(y => y.id === x)!.kind !== 'devin-cloud'), p.name + ' needs a local provider for reviews');
    check(p.merge === 'auto' || p.merge === 'owner', 'merge policy of ' + p.name);
    check(p.mergeMethod === undefined || ['squash', 'merge', 'rebase'].includes(p.mergeMethod), 'mergeMethod of ' + p.name);
    check(commands(p.setup) && commands(p.verify) && (p.requiredChecks === undefined || Array.isArray(p.requiredChecks) && p.requiredChecks.every(x => text(x))), 'checks of ' + p.name);
    check(p.merge === 'owner' || p.verify?.length || p.requiredChecks?.length, p.name + ' cannot merge automatically without verify commands or requiredChecks');
    check(p.contextFile === undefined || absolute(p.contextFile), 'contextFile of ' + p.name);
    check(range(p.ciTimeoutMinutes, 1, 1440) && range(p.commandTimeoutMinutes, 1, 600), 'limits of ' + p.name);
  }
  return c;
}
/** The file selects executables and accounts, so nobody else may be able to change it. */
export function readExecutorConfig(file: string): ExecutorConfig {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024 || process.platform !== 'win32' && (stat.mode & 0o022) !== 0) throw new Error('Executor config must be a regular file that only its owner can write');
  return validateExecutorConfig(JSON.parse(fs.readFileSync(file, 'utf8')) as ExecutorConfig);
}
