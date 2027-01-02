import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

/**
 * Start requests from the REST and MCP service. That service runs under its own
 * account and can only leave a small file here; the executor decides what to do with it.
 */
export interface StartRequest { schemaVersion: 1; id: string; repository: string; ticketPath: string; agent: string; requestedAt: string; }
const NAME = /^start-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/;
const MAX_BYTES = 4096;
const MAX_WAITING = 100;
const KEEP_MS = 24 * 3600000;

export function writeStartRequest(directory: string, input: Pick<StartRequest, 'repository' | 'ticketPath' | 'agent'>): StartRequest {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Start directory unavailable');
  if (fs.readdirSync(directory).length >= MAX_WAITING) throw new Error('Too many waiting start requests');
  const request: StartRequest = { schemaVersion: 1, id: randomUUID(), ...input, requestedAt: new Date().toISOString() };
  const file = path.join(directory, 'start-' + request.id + '.json'), temp = path.join(directory, '.' + request.id + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(request), { flag: 'wx', mode: 0o640 });
  fs.renameSync(temp, file);
  return request;
}
/** Returns valid requests. Files that are broken, foreign or a day old are removed. */
export function readStartRequests(directory: string, uid: number, now = Date.now()): StartRequest[] {
  const requests: StartRequest[] = [];
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name), id = name.match(NAME)?.[1];
    if (!id) {
      if (/^\.[a-f0-9-]{36}\.tmp$/.test(name) && now - fs.lstatSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file);
      continue;
    }
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let raw: any;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || stat.size > MAX_BYTES) throw new Error('Unsafe start request');
        raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
      const at = Date.parse(raw.requestedAt);
      if (raw.schemaVersion !== 1 || raw.id !== id || ![raw.repository, raw.ticketPath, raw.agent].every(v => typeof v === 'string' && v.length <= 500) || !(at <= now + 60000 && now - at < KEEP_MS)) throw new Error('Invalid start request');
      requests.push({ schemaVersion: 1, id, repository: raw.repository, ticketPath: raw.ticketPath, agent: raw.agent, requestedAt: new Date(at).toISOString() });
    } catch { fs.rmSync(file, { force: true }); }
  }
  return requests;
}
export function removeStartRequest(directory: string, id: string): void { fs.rmSync(path.join(directory, 'start-' + id + '.json'), { force: true }); }
