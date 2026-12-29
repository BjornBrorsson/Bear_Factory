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

export type CopilotTrustStatus = 'listed' | 'not-listed' | 'unavailable';
const MAX_CONFIG_BYTES = 256 * 1024;

function protectedRegular(stat: fs.BigIntStats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size > 0n &&
    stat.size <= BigInt(MAX_CONFIG_BYTES) && hasStableDirectoryIdentity(stat) &&
    (process.platform === 'win32' || (stat.mode & 0o022n) === 0n &&
      typeof process.getuid === 'function' && stat.uid === BigInt(process.getuid()));
}

function samePreimage(a: fs.BigIntStats,b: fs.BigIntStats): boolean {
  return protectedRegular(a) && protectedRegular(b) && a.dev === b.dev && a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs && a.uid === b.uid && a.mode === b.mode &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Read-only, bounded inspection of Copilot's own trust list. Do not follow a
 * config/directory symlink or consume a changed preimage. Missing, unreadable,
 * unsupported or malformed data is unavailable, not a verified empty list.
 * This is display evidence only; it is not provider authorization. */
function readCopilotFolders(home: string): string[] {
  const parent = captureNativeDirectory(home);
  if (!parent) throw Error('Unverified config home');
  const dir = captureNativeDirectory(path.join(parent.path,'.copilot'));
  if (!dir) throw Error('Unverified config directory');
  const dirStat = fs.lstatSync(dir.path,{bigint:true});
  if (process.platform !== 'win32' && ((dirStat.mode & 0o022n) !== 0n ||
      typeof process.getuid !== 'function' || dirStat.uid !== BigInt(process.getuid()))) throw Error('Unprotected config directory');
  const file=path.join(dir.path,'config.json'),before=fs.lstatSync(file,{bigint:true});
  if (!protectedRegular(before)) throw Error('Unprotected config record');
  // O_NOFOLLOW is supported on POSIX. Where unavailable, verify the open
  // descriptor against the lstat preimage before reading a single byte.
  const nofollow=process.platform!=='win32'&&typeof fs.constants.O_NOFOLLOW==='number'?fs.constants.O_NOFOLLOW:0;
  const fd=fs.openSync(file,fs.constants.O_RDONLY|nofollow);
  try {
    const opened=fs.fstatSync(fd,{bigint:true});
    if(!samePreimage(before,opened))throw Error('Config identity changed before read');
    const data=Buffer.alloc(Number(before.size)+1);let n=0;
    while(n<data.length){const got=fs.readSync(fd,data,n,data.length-n,null);if(!got)break;n+=got;}
    if(n!==Number(before.size)||!samePreimage(opened,fs.fstatSync(fd,{bigint:true}))||
      !samePreimage(opened,fs.lstatSync(file,{bigint:true}))||!directoryIdentityCurrent(parent)||
      !directoryIdentityCurrent(dir))throw Error('Config preimage changed during read');
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,n));
    const lines=text.split(/\r?\n/);
    while(lines.length&&/^\s*\/\//.test(lines[0]))lines.shift();
    const parsed:unknown=JSON.parse(lines.join('\n'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Invalid config');
    const folders=(parsed as {trustedFolders?:unknown}).trustedFolders;
    if(folders===undefined)return [];
    if(!Array.isArray(folders)||folders.length>1000||folders.some(f=>typeof f!=='string'||f.length>4096))
      throw Error('Invalid trust list');
    return folders as string[];
  }finally{fs.closeSync(fd);}
}

export function copilotTrustStatus(folder: string, home: string = os.homedir()): CopilotTrustStatus {
  try {
    if(!captureNativeDirectory(folder))return 'unavailable';
    return readCopilotFolders(home).some(f=>sameNativePath(f,folder))?'listed':'not-listed';
  }catch{return 'unavailable';}
}

/** Compatibility status only: false includes unavailable. Prefer the explicit status. */
export function copilotTrusts(folder: string, home: string = os.homedir()): boolean {
  return copilotTrustStatus(folder,home)==='listed';
}

/** Legacy mutator entry points fail closed. Copilot is another writer and Node's
 * portable filesystem API cannot atomically compare-and-replace its preimage.
 * No temp file, rename, config creation or mutation is attempted. */
export function addCopilotTrustedFolder(_folder: string, _home: string = os.homedir(), _expected?: TrustedWorkspaceRoot): never {
  throw Error('Automatic Copilot configuration writes are disabled. Use Copilot native interactive workspace trust.');
}

export function removeCopilotTrustedFolder(_folder: string, _home: string = os.homedir()): never {
  throw Error('Automatic Copilot configuration writes are disabled. Revoke trust through Copilot itself.');
}
