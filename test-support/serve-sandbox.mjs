// The live server's tests share these: a sealed sandbox to run the script in (fixture HOME, scratch TMPDIR where the
// state file goes, a stub `claude` that fails), HTTP and SSE clients for its pages, and helpers for what it serves.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.mjs');
export const fixtureDir = join(here, '..', 'test', 'fixtures', 'home', '.claude', 'projects', '-fixture-project');

// A scratch HOME holding a copy of one fixture session, which the script runs as the current session.
// `claude`: the stub's shell script after its #! line (default: it fails). `env`: extra environment variables.
// `copyScript`: run a copy of the scripts folder in the sandbox (`script` is its entry), so a test can change it.
export function sandbox(session = 'fixture-exact', { claude, env: extraEnv, copyScript } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-serve-'));
  const bin = join(tmp, 'bin'), home = join(tmp, 'home'), dir = join(home, '.claude', 'projects', '-fixture-project');
  mkdirSync(bin); mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), '@exit /b 97\r\n');
  else { writeFileSync(join(bin, 'claude'), '#!/bin/sh\n' + (claude ?? 'exit 97') + '\n'); chmodSync(join(bin, 'claude'), 0o755); }
  const transcript = join(dir, session + '.jsonl'), scriptPath = copyScript ? join(tmp, 'scripts', 'context-treemap.mjs') : script;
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
  const run = (id, args) => execFileSync(process.execPath, [scriptPath, ...args], { cwd: tmp, env: { ...env, CLAUDE_CODE_SESSION_ID: id }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cli = (...args) => run(session, args);
  cli.as = (id) => (...args) => run(id, args);
  // What a run wrote to stderr.
  cli.stderr = (...args) => spawnSync(process.execPath, [scriptPath, ...args], { cwd: tmp, env, encoding: 'utf8' }).stderr;
  const statePathOf = (id) => join(tmp, 'context-treemap-' + id + '.json');
  const statePath = statePathOf(session);
  const cleanup = () => {
    for (const f of readdirSync(tmp).filter((f) => /^context-treemap-.*\.json$/.test(f)))
      try { process.kill(JSON.parse(readFileSync(join(tmp, f), 'utf8')).pid, 'SIGTERM'); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  };
  const state = () => JSON.parse(readFileSync(statePath, 'utf8')); // the running server's pid, url and key
  return { dir, transcript, statePath, statePathOf, state, cli, cleanup, script: scriptPath };
}

// GET with an optional Host header; resolves { status, body }. No keep-alive: a server replaced on the same port
// resets the old one's sockets.
export const get = (url, headers = {}) => new Promise((res, rej) => {
  request(url, { headers, agent: false }, (r) => { let body = ''; r.setEncoding('utf8').on('data', (c) => { body += c; }).on('end', () => res({ status: r.statusCode, body })); })
    .on('error', rej).end();
});

// An SSE subscription: next() resolves with the next page model's parsed data; `details` holds the last details event;
// `ended` resolves when the server ends the stream.
export function subscribe(url) {
  const queue = [], waiting = [];
  let buf = '', ended;
  const endedP = new Promise((res) => { ended = res; });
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
      if (waiting.length) waiting.shift()(data); else queue.push(data);
    }
  }));
  req.on('error', () => {}).end();
  const next = (ms = 8000) => (queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no SSE event within ' + ms + 'ms')), ms);
    waiting.push((d) => { clearTimeout(t); res(d); });
  }));
  const sub = { next, close: () => req.destroy(), ended: endedP, details: null, build: null };
  return sub;
}

// The list behind a content key, or one item of it in full: { status, body }.
export const content = async (url, key, item) => {
  const r = await get(url + 'content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : ''));
  return { status: r.status, body: JSON.parse(r.body) };
};
// The page model's nodes that have a content key.
export const nodesWithContent = (model) => {
  const out = [];
  (function walk(n) { if (n.content) out.push(n); n.children?.forEach(walk); })({ children: model.nodes });
  return out;
};
export const tokens = (xs) => xs.reduce((s, x) => s + x.tokens, 0);
export const SUMMARY = /^Summary of the earlier conversation/;
export const line = (o) => JSON.stringify({ sessionId: 'fixture-exact', cwd: '/work/fixture-project', timestamp: '2026-01-15T09:03:00.000Z', ...o }) + '\n';

// Waits until `check` returns true, for up to `ms`.
export async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 50)))
    if (Date.now() > end) throw new Error('timed out');
}

// Rejects unless `p` settles within `ms`.
export const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' within ' + ms + 'ms')), ms))]);
