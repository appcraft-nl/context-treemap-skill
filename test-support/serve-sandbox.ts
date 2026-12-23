// The live server's tests share these: a sealed sandbox to run the script in (fixture HOME, scratch TMPDIR where the
// state file goes, a stub `claude` that fails), HTTP and SSE clients for its pages, and helpers for what it serves.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContentItem, ContentRow, Data, Detail, Entry, ServerState, TreeNode } from '../scripts/lib/types.d.ts';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.ts');
export const fixtureDir = join(here, '..', 'test', 'fixtures', 'home', '.claude', 'projects', '-fixture-project');

// A scratch HOME holding a copy of one fixture session, which the script runs as the current session.
// `claude`: the stub's shell script after its #! line (default: it fails). `env`: extra environment variables.
// `copyScript`: run a copy of the scripts folder in the sandbox (`script` is its entry), so a test can change it.
interface SandboxOptions { claude?: string; env?: NodeJS.ProcessEnv; copyScript?: boolean }

export function sandbox(session = 'fixture-exact', { claude, env: extraEnv, copyScript }: SandboxOptions = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-serve-'));
  const bin = join(tmp, 'bin'), home = join(tmp, 'home'), dir = join(home, '.claude', 'projects', '-fixture-project');
  mkdirSync(bin); mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), '@exit /b 97\r\n');
  else { writeFileSync(join(bin, 'claude'), '#!/bin/sh\n' + (claude ?? 'exit 97') + '\n'); chmodSync(join(bin, 'claude'), 0o755); }
  const transcript = join(dir, session + '.jsonl'), scriptPath = copyScript ? join(tmp, 'scripts', 'context-treemap.ts') : script;
  if (copyScript) cpSync(dirname(script), dirname(scriptPath), { recursive: true });
  copyFileSync(join(fixtureDir, session + '.jsonl'), transcript);
  const env = {
    PATH: [bin, dirname(process.execPath)].join(delimiter),
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
    CLAUDE_CODE_SESSION_ID: session,
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
    ...extraEnv,
  };
  // `cli.as(id)` runs as another session of the same project, as after /clear.
  const run = (id: string, args: string[]) => execFileSync(process.execPath, [scriptPath, ...args], { cwd: tmp, env: { ...env, CLAUDE_CODE_SESSION_ID: id }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cli = (...args: string[]) => run(session, args);
  cli.as = (id: string) => (...args: string[]) => run(id, args);
  // What a run wrote to stderr.
  cli.stderr = (...args: string[]) => spawnSync(process.execPath, [scriptPath, ...args], { cwd: tmp, env, encoding: 'utf8' }).stderr;
  const statePathOf = (id: string) => join(tmp, 'context-treemap-' + id + '.json');
  const statePath = statePathOf(session);
  const cleanup = () => {
    for (const f of readdirSync(tmp).filter((f) => /^context-treemap-.*\.json$/.test(f)))
      try { process.kill(JSON.parse(readFileSync(join(tmp, f), 'utf8')).pid, 'SIGTERM'); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  };
  const state = (): ServerState => JSON.parse(readFileSync(statePath, 'utf8')); // the running server's pid, url and key
  return { dir, transcript, statePath, statePathOf, state, cli, cleanup, script: scriptPath };
}

// GET with an optional Host header; resolves { status, body }. No keep-alive: a server replaced on the same port
// resets the old one's sockets.
export const get = (url: string, headers: OutgoingHttpHeaders = {}) => new Promise<{ status: number | undefined; body: string }>((res, rej) => {
  request(url, { headers, agent: false }, (r) => { let body = ''; r.setEncoding('utf8').on('data', (c) => { body += c; }).on('end', () => res({ status: r.statusCode, body })); })
    .on('error', rej).end();
});

// An SSE subscription: next() resolves with the next page model's parsed data; `details` holds the last details event;
// `ended` resolves when the server ends the stream.
export type StreamModel = Omit<Data, 'details'> & { details?: undefined };
interface Subscription {
  next(ms?: number): Promise<StreamModel>;
  close(): void;
  ended: Promise<void>;
  details: Record<string, Detail> | null;
  build: string | null;
}

export function subscribe(url: string): Subscription {
  const queue: StreamModel[] = [], waiting: ((data: StreamModel) => void)[] = [];
  let buf = '';
  let ended!: () => void;
  const endedP = new Promise<void>((res) => { ended = res; });
  const req = request(url, (r) => r.setEncoding('utf8').on('end', ended).on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const event = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = event.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue; // heartbeat
      const data = JSON.parse(line.slice(6));
      if (event.startsWith('event: details\n')) { sub.details = data; continue; }
      if (event.startsWith('event: build\n')) { sub.build = data; continue; }
      if (waiting.length) waiting.shift()!(data); else queue.push(data);
    }
  }));
  req.on('error', () => {}).end();
  const next = (ms = 8000) => (queue.length ? Promise.resolve(queue.shift()!) : new Promise<StreamModel>((res, rej) => {
    const t = setTimeout(() => rej(new Error('no SSE event within ' + ms + 'ms')), ms);
    waiting.push((d) => { clearTimeout(t); res(d); });
  }));
  const sub: Subscription = { next, close: () => req.destroy(), ended: endedP, details: null, build: null };
  return sub;
}

interface JsonResponse<T> { status: number | undefined; body: T | null }
export async function getJson<T>(url: string): Promise<JsonResponse<T>> {
  const r = await get(url);
  return { status: r.status, body: JSON.parse(r.body) };
}

// The list behind a content key, or one item of it in full. A missing view or key returns null with status 404.
export function content(url: string, key: string, item?: null): Promise<JsonResponse<ContentRow[]>>;
export function content(url: string, key: string, item: number): Promise<JsonResponse<ContentItem>>;
export function content(url: string, key: string, item?: number | null) {
  return getJson<ContentRow[] | ContentItem>(url + 'content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : ''));
}
// The page model's nodes that have a content key.
export const nodesWithContent = (model: Pick<Data, 'nodes'>) => {
  const out: (TreeNode & { content: string })[] = [];
  function walk(n: TreeNode) { if (n.content) out.push(n as TreeNode & { content: string }); n.children?.forEach(walk); }
  model.nodes.forEach(walk);
  return out;
};
export const tokens = (xs: { tokens: number }[]) => xs.reduce((s, x) => s + x.tokens, 0);
export const SUMMARY = /^Summary of the earlier conversation/;
export const line = (o: Entry) => JSON.stringify({ sessionId: 'fixture-exact', cwd: '/work/fixture-project', timestamp: '2026-01-15T09:03:00.000Z', ...o }) + '\n';

// Waits until `check` returns true, for up to `ms`.
export async function until(check: () => unknown | Promise<unknown>, ms = 8000) {
  for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 50)))
    if (Date.now() > end) throw new Error('timed out');
}

// Rejects unless `p` settles within `ms`.
export const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(what + ' within ' + ms + 'ms')), ms))]);
