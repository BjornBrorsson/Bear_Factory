import * as fs from 'node:fs';
import * as path from 'node:path';

/** Bounded strict JSON (UTF-8, no BOM, no decoded duplicate keys, no prototype inheritance). */
export function strictJson(bytes: Uint8Array, maxBytes: number): unknown {
  if (bytes.length < 2 || bytes.length > maxBytes) throw Error('Invalid byte length');
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let i = 0, nodes = 0;
  const ws = () => { while (/[ \t\r\n]/.test(source[i] ?? '')) i++; };
  const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const take = (re: RegExp): string => {
    re.lastIndex = i; const m = re.exec(source);
    if (!m) throw Error('Invalid JSON token');
    i = re.lastIndex; return m[0];
  };
  const string = (): string => { ws(); return JSON.parse(take(stringToken)); };
  const expect = (ch: string) => { ws(); if (source[i++] !== ch) throw Error('Invalid JSON syntax'); };
  const value = (depth: number): unknown => {
    if (++nodes > 250_000 || depth > 16) throw Error('JSON complexity limit');
    ws(); const ch = source[i];
    if (ch === '"') return string();
    if (ch === '{') {
      i++; const out: Record<string, unknown> = Object.create(null); ws();
      if (source[i] === '}') { i++; return out; }
      for (;;) {
        const key = string();
        if (Object.prototype.hasOwnProperty.call(out, key)) throw Error('Duplicate JSON member');
        expect(':'); out[key] = value(depth + 1); ws();
        if (source[i] === '}') { i++; return out; } expect(',');
      }
    }
    if (ch === '[') {
      i++; const out: unknown[] = []; ws();
      if (source[i] === ']') { i++; return out; }
      for (;;) {
        if (out.length >= 6000) throw Error('JSON array limit');
        out.push(value(depth + 1)); ws();
        if (source[i] === ']') { i++; return out; } expect(',');
      }
    }
    for (const [literal, parsed] of [['true', true], ['false', false], ['null', null]] as const) {
      if (source.startsWith(literal, i)) { i += literal.length; return parsed; }
    }
    const n = Number(take(numberToken)); if (!Number.isFinite(n)) throw Error('Invalid JSON number'); return n;
  };
  const parsed = value(0); ws();
  if (i !== source.length) throw Error('Trailing JSON data');
  return parsed;
}

export function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Expected object');
  return raw as Record<string, unknown>;
}
export function exact(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  const r = record(raw);
  if (Object.keys(r).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(r,k))) throw Error('Unexpected config shape');
  return r;
}
export function validUid(uid: unknown): uid is number {
  return typeof uid === 'number' && Number.isInteger(uid) && uid >= 0 && uid < 0xffffffff;
}
export function absoluteFile(file: unknown): file is string {
  return typeof file === 'string' && file.length <= 2048 && path.isAbsolute(file) && path.resolve(file) === file && file !== path.parse(file).root && !file.includes('\0');
}
function ancestry(file: string, publisherUid: number): void {
  const parent = path.dirname(file), root = path.parse(parent).root;
  const dirs = [root];
  for (const name of path.relative(root,parent).split(path.sep).filter(Boolean)) dirs.push(path.join(dirs[dirs.length-1],name));
  for (const dir of dirs) {
    const s = fs.lstatSync(dir);
    if (!s.isDirectory() || (s.uid !== 0 && s.uid !== publisherUid) || (s.mode & 0o022) !== 0) throw Error('Unsafe input ancestry');
    if (dir === parent && (s.uid !== publisherUid || ![0o700,0o750].includes(s.mode & 0o7777))) throw Error('Input directory not protected');
  }
}
function safeFile(s: fs.Stats, uid: number, max: number): boolean {
  return s.isFile() && s.nlink === 1 && s.uid === uid && [0o600,0o640].includes(s.mode & 0o7777) && s.size >= 2 && s.size <= max;
}
function same(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mode===b.mode && a.nlink===b.nlink && a.uid===b.uid && a.gid===b.gid &&
    a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
}
/** Reads only an explicitly configured protected file; no request-derived paths. */
export function protectedJson(file: string, publisherUid: number, maxBytes: number): unknown {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || !fs.constants.O_NOFOLLOW || !absoluteFile(file) || !validUid(publisherUid)) throw Error('Protected Linux input required');
  if (fs.realpathSync(file) !== file) throw Error('Non-canonical input');
  ancestry(file,publisherUid);
  const initial = fs.lstatSync(file);
  if (!safeFile(initial,publisherUid,maxBytes)) throw Error('Unsafe input file');
  const fd = fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!safeFile(before,publisherUid,maxBytes) || !same(initial,before)) throw Error('Changing input file');
    const buf = Buffer.alloc(before.size+1);
    let read = 0;
    while (read < buf.length) { const n = fs.readSync(fd,buf,read,buf.length-read,null); if (!n) break; read += n; }
    const after = fs.fstatSync(fd);
    if (read !== before.size || !safeFile(after,publisherUid,maxBytes) || !same(before,after)) throw Error('Changing input file');
    ancestry(file,publisherUid);
    if (!same(after,fs.lstatSync(file))) throw Error('Changed input path');
    return strictJson(buf.subarray(0,read),maxBytes);
  } finally { fs.closeSync(fd); }
}
export function protectedConfigJson(file: string): unknown {
  if (process.platform!=='linux' || typeof process.getuid!=='function' || !absoluteFile(file)) throw Error('Protected Linux config required');
  const s = fs.lstatSync(file);
  if (s.uid!==0 || process.getuid()===0 || process.geteuid?.()!==process.getuid()) throw Error('Config must be root-owned and reader separately unprivileged');
  return readOnlyProtectedJson(file,s.uid,64*1024);
}

/** Production reader: independently refuse the actual runtime identity if it can
 * modify a source or its ancestry (including group/ACL or elevated capabilities).
 * The lower-level protectedJson is also exercised directly against synthetic
 * test-owned files; only this entry point is used by the production service. */
export function readOnlyProtectedJson(file:string,publisherUid:number,maxBytes:number):unknown {
  if(process.platform!=='linux'||!validUid(process.getuid?.())||process.getuid()===0||
     process.geteuid?.()!==process.getuid()||publisherUid===process.getuid())throw Error('Separate protected reader required');
  function noWrite(candidate:string):void {
    try{fs.accessSync(candidate,fs.constants.W_OK);}catch(e){if((e as NodeJS.ErrnoException).code==='EACCES'||(e as NodeJS.ErrnoException).code==='EPERM'||(e as NodeJS.ErrnoException).code==='EROFS')return;throw e;}
    throw Error('Reader has write access');
  }
  noWrite(file);
  let dir=path.dirname(file);
  for(;;){noWrite(dir);const parent=path.dirname(dir);if(parent===dir)break;dir=parent;}
  return protectedJson(file,publisherUid,maxBytes);
}
