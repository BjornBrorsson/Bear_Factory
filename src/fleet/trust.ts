import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Physical local directory identity captured while inspecting a native path.
 * This is not a capability to bypass a provider's own workspace trust. */
export interface TrustedWorkspaceRoot {
  path: string;
  device: string;
  inode: string;
  birthtimeNs: string;
}

function nativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || raw.includes('\0')) return undefined;
  const windows = process.platform === 'win32';
  // Reject drive-relative, root-relative, device and UNC paths. Automatic trust
  // is deliberately limited to local native directories, not network aliases.
  if (windows ? !/^[A-Za-z]:[\\/]/.test(raw) : !path.isAbsolute(raw) || raw.startsWith('//') || raw.includes('\\')) return undefined;
  const pieces = raw.split(windows ? /[\\/]/ : /\//);
  if (pieces.some(p => p === '.' || p === '..') || pieces.length > 128) return undefined;
  return path.resolve(raw);
}

function comparablePath(a: string, b: string): boolean {
  // On Windows a case alias is acceptable only after physical identity checks.
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Pure predicate also exercised with synthetic unknown/reused identities. A
 * zero birth time is unknown on some filesystems, not durable identity proof. */
export function hasStableDirectoryIdentity(value: { dev: bigint; ino: bigint; birthtimeNs: bigint }): boolean {
  return typeof value.dev === 'bigint' && typeof value.ino === 'bigint' && typeof value.birthtimeNs === 'bigint' &&
    value.dev >= 0n && value.ino > 0n && value.birthtimeNs > 0n;
}

function identity(p: string): TrustedWorkspaceRoot | undefined {
  const stat = fs.lstatSync(p, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !hasStableDirectoryIdentity(stat)) return undefined;
  return { path: p, device: stat.dev.toString(), inode: stat.ino.toString(), birthtimeNs: stat.birthtimeNs.toString() };
}

function equalIdentity(a: TrustedWorkspaceRoot, b: TrustedWorkspaceRoot): boolean {
  return comparablePath(a.path, b.path) && a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;
}

/** Capture an existing, absolute local directory. Reject symlink/junction
 * components, foreign/relative syntax, dot traversal and realpath aliases.
 * Re-read the final identity after resolving to detect observed replacement. */
export function captureNativeDirectory(raw: unknown): TrustedWorkspaceRoot | undefined {
  const p = nativePath(raw);
  if (!p) return undefined;
  try {
    let current = p;
    for (;;) {
      if (!identity(current)) return undefined;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const before = identity(p);
    const physical = nativePath(fs.realpathSync.native(p));
    if (!before || !physical || !comparablePath(p, physical)) return undefined;
    const after = identity(physical);
    if (!after || !equalIdentity(before, after)) return undefined;
    return after;
  } catch { return undefined; }
}

function validStored(value: unknown): value is TrustedWorkspaceRoot {
  if (!value || typeof value !== 'object') return false;
  const r = value as TrustedWorkspaceRoot;
  return !!nativePath(r.path) && [r.device,r.inode,r.birthtimeNs].every(v => typeof v === 'string' && /^\d{1,40}$/.test(v)) &&
    hasStableDirectoryIdentity({dev:BigInt(r.device),ino:BigInt(r.inode),birthtimeNs:BigInt(r.birthtimeNs)});
}

/** Stored legacy string roots intentionally do not grant trust. A directory
 * replaced under the same name must be explicitly trusted again. */
export function directoryIdentityCurrent(value: unknown): value is TrustedWorkspaceRoot {
  if (!validStored(value)) return false;
  const current = captureNativeDirectory(value.path);
  return !!current && equalIdentity(value, current);
}

export function sameNativePath(a: unknown, b: unknown): boolean {
  const ap = nativePath(a), bp = nativePath(b);
  if (!ap || !bp) return false;
  if (ap === bp) return true;
  const ai = captureNativeDirectory(ap), bi = captureNativeDirectory(bp);
  return !!ai && !!bi && equalIdentity(ai, bi);
}

/** Physical containment, not lexical prefix. Each candidate parent is already
 * required to be a real local directory, and the approved root's identity must
 * still be current. This is a trust status check, not execution authorization. */
export function isTrusted(trustedRoots: readonly unknown[], cwd: string): boolean {
  if (!Array.isArray(trustedRoots)) return false;
  const current = captureNativeDirectory(cwd);
  if (!current) return false;
  return trustedRoots.some(root => {
    if (!directoryIdentityCurrent(root)) return false;
    try {
      let p = current.path;
      for (;;) {
        const ancestor = identity(p);
        if (!ancestor) return false;
        if (equalIdentity(root, ancestor)) return true;
        const parent = path.dirname(p);
        if (parent === p) return false;
        p = parent;
      }
    } catch { return false; }
  });
}

interface CopilotConfig { header: string; json: any; file: string }

/** ~/.copilot/config.json starts with "//" comment lines followed by JSON: keep the comments when rewriting. */
function readCopilotConfig(home: string): CopilotConfig {
  const file = path.join(home, '.copilot', 'config.json');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const lines = text.split(/\r?\n/);
  const header: string[] = [];
  while (lines.length && /^\s*\/\//.test(lines[0])) header.push(lines.shift()!);
  let json: any = {};
  try { json = JSON.parse(lines.join('\n') || '{}'); } catch { throw new Error('Could not parse Copilot configuration; not changing it.'); }
  return { header: header.join('\n'), json, file };
}

function writeCopilotConfig(c: CopilotConfig): void {
  fs.mkdirSync(path.dirname(c.file), { recursive: true });
  const body = JSON.stringify(c.json, null, 2);
  const tmp = c.file + '.tmp';
  fs.writeFileSync(tmp, (c.header ? c.header + '\n' : '') + body + '\n', 'utf8');
  fs.renameSync(tmp, c.file);
}

/** Explicit Copilot CLI trust-list edit for a verified native folder only.
 * Copilot owns its own path-based trust semantics; this is not Factory's grant. */
export function addCopilotTrustedFolder(folder: string, home: string = os.homedir(), expected?: TrustedWorkspaceRoot): { changed: boolean; file: string } {
  const target = captureNativeDirectory(folder);
  if (!target || expected && !equalIdentity(target, expected)) throw new Error('Cannot trust an unverified or changed native directory.');
  const c = readCopilotConfig(home);
  const list: unknown[] = Array.isArray(c.json.trustedFolders) ? c.json.trustedFolders : [];
  if (list.some(f => sameNativePath(f, target.path))) return { changed: false, file: c.file };
  if (!directoryIdentityCurrent(target)) throw new Error('Trusted directory changed; confirmation required again.');
  c.json.trustedFolders = [...list, target.path];
  writeCopilotConfig(c);
  return { changed: true, file: c.file };
}

export function removeCopilotTrustedFolder(folder: string, home: string = os.homedir()): { changed: boolean; file: string } {
  const c = readCopilotConfig(home);
  const list: unknown[] = Array.isArray(c.json.trustedFolders) ? c.json.trustedFolders : [];
  const next = list.filter(f => !sameNativePath(f, folder));
  if (next.length === list.length) return { changed: false, file: c.file };
  c.json.trustedFolders = next;
  writeCopilotConfig(c);
  return { changed: true, file: c.file };
}

export function copilotTrusts(folder: string, home: string = os.homedir()): boolean {
  try {
    if (!captureNativeDirectory(folder)) return false;
    const c = readCopilotConfig(home);
    return Array.isArray(c.json.trustedFolders) && c.json.trustedFolders.some((f: unknown) => sameNativePath(f, folder));
  } catch { return false; }
}
