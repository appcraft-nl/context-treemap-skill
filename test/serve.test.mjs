// End-to-end test of --serve: start the live server on a copy of a fixture session, append to its transcript and
// watch the change arrive over SSE; then reuse, staleness after a new /context run, and --stop.
// Sealed like the golden tests: fixture HOME, scratch TMPDIR (where the state file goes), a stub `claude` that fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.mjs');
const fixtureSession = join(here, 'fixtures', 'home', '.claude', 'projects', '-fixture-project', 'fixture-exact.jsonl');

function sandbox() {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-serve-'));
  const bin = join(tmp, 'bin'), home = join(tmp, 'home'), dir = join(home, '.claude', 'projects', '-fixture-project');
  mkdirSync(bin); mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.cmd'), '@exit /b 97\r\n');
  else { writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 97\n'); chmodSync(join(bin, 'claude'), 0o755); }
  const transcript = join(dir, 'fixture-exact.jsonl');
  copyFileSync(fixtureSession, transcript);
  const env = {
    PATH: [bin, dirname(process.execPath)].join(delimiter),
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
    CLAUDE_CODE_SESSION_ID: 'fixture-exact',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const statePath = join(tmp, 'context-treemap-fixture-exact.json');
  const cli = (...args) => execFileSync(process.execPath, [script, ...args], { cwd: tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => {
    try { process.kill(JSON.parse(readFileSync(statePath, 'utf8')).pid, 'SIGTERM'); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  };
  return { transcript, statePath, cli, cleanup };
}

// GET with an optional Host header; resolves { status, body }.
const get = (url, headers = {}) => new Promise((res, rej) => {
  request(url, { headers }, (r) => { let body = ''; r.setEncoding('utf8').on('data', (c) => { body += c; }).on('end', () => res({ status: r.statusCode, body })); })
    .on('error', rej).end();
});

// An SSE subscription: next() resolves with the next page model's parsed data; `details` holds the last details event.
function subscribe(url) {
  const queue = [], waiting = [];
  let buf = '';
  const req = request(url, (r) => r.setEncoding('utf8').on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const event = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = event.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue; // heartbeat
      const data = JSON.parse(line.slice(6));
      if (event.startsWith('event: details\n')) { sub.details = data; continue; }
      if (waiting.length) waiting.shift()(data); else queue.push(data);
    }
  }));
  req.on('error', () => {}).end();
  const next = (ms = 8000) => (queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no SSE event within ' + ms + 'ms')), ms);
    waiting.push((d) => { clearTimeout(t); res(d); });
  }));
  const sub = { next, close: () => req.destroy(), details: null };
  return sub;
}

const line = (o) => JSON.stringify({ sessionId: 'fixture-exact', cwd: '/work/fixture-project', timestamp: '2026-01-15T09:03:00.000Z', ...o }) + '\n';

test('--serve pushes transcript changes to the page and stops on --stop', async () => {
  const { transcript, statePath, cli, cleanup } = sandbox();
  try {
    const [url, ...rest] = cli('--serve', '--no-open', '--history', 'none').split('\n');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.match(rest.join('\n'), /^# Context usage$/m, 'summary printed after the URL');
    assert.ok(existsSync(statePath));

    const pageRes = await get(url);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.body, /^const LIVE = true;$/m);
    assert.match(pageRes.body, /^let DATA = /m);
    assert.equal((await get(url, { host: 'attacker.example:' + new URL(url).port })).status, 403, 'foreign Host header refused');

    const events = subscribe(url + 'events');
    const first = await events.next();
    assert.match(first.header[1], /^30k \//); // the fixture's last reply: 29,990 in + 40 out
    // The details go out once, as their own event, before the model; the model itself leaves them out.
    assert.equal(first.details, undefined);
    assert.ok(events.details && typeof events.details === 'object', 'no details event on connect');

    // A new user message and reply: the window grows to 30,100 + 60.
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'And now?' } })
      + line({ type: 'assistant', message: { id: 'm7', role: 'assistant', content: [{ type: 'text', text: 'Still three.' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 60 } } }));
    const second = await events.next();
    const used = second.nodes.filter((n) => !n.deferred && !n.empty).reduce((s, n) => s + n.value, 0);
    assert.ok(Math.abs(used - 30160) <= second.nodes.length, 'window adds up to ' + used);
    assert.notDeepEqual(second.nodes, first.nodes);

    // A tile's content: the transcript text behind a Messages bucket or a tool's calls, read on demand.
    const keys = [];
    (function walk(n) { if (n.content) keys.push(n.content); n.children?.forEach(walk); })({ children: second.nodes });
    assert.ok(keys.includes('bucket:Your messages & commands') && keys.includes('calls:mcp__acme__search'), 'content keys: ' + keys);
    const json = async (key, item) => {
      const r = await get(url + 'content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : ''));
      return { status: r.status, body: JSON.parse(r.body) };
    };
    // The list: one light row per item, without its text.
    const mine = (await json('bucket:Your messages & commands')).body;
    assert.ok(mine.every((x) => typeof x.summary === 'string' && x.tokens >= 0 && !('sections' in x)));
    assert.equal(mine.at(-1).summary, 'And now?', 'the appended message is there');
    assert.ok(!mine.some((x) => x.summary.startsWith('Summary of the earlier conversation')), 'the compaction summary is not a message');
    // One item in full: a call is its input and its result, together.
    const [call] = (await json('calls:mcp__acme__search')).body;
    assert.equal(call.summary, 'docs');
    const full = (await json('calls:mcp__acme__search', call.i)).body;
    assert.deepEqual(full.sections.map((x) => x.label), ['Input', 'Result']);
    assert.deepEqual(full.sections[0].input, { q: 'docs' });
    assert.match(full.sections[1].text, /^Result line about the fixture docs/);
    assert.equal(full.sections.reduce((s, x) => s + x.tokens, 0), call.tokens);
    assert.equal((await json('calls:no-such-tool')).status, 404);
    assert.equal((await json('calls:mcp__acme__search', 99)).status, 404);

    // Running --serve again with the same arguments reuses the server.
    assert.equal(cli('--serve', '--no-open', '--history', 'none').split('\n')[0], url);

    // A /context run after startup makes the server stale: the page says so, and the next --serve replaces it.
    const ctx = readFileSync(fixtureSession, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .find((o) => typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage'));
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: ctx.message.content } }));
    const third = await events.next();
    assert.match(third.header.at(-1), /newer \/context output/);
    assert.equal((await get(url + 'summary')).status, 409);
    events.close();
    const url2 = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    assert.notEqual(url2, url);
    await assert.rejects(get(url), 'the stale server is gone');

    assert.match(cli('--stop'), /^Stopped the live treemap at /);
    assert.ok(!existsSync(statePath));
    await new Promise((r) => setTimeout(r, 200));
    await assert.rejects(get(url2), 'the server is gone after --stop');
    assert.match(cli('--stop'), /^No live treemap is running/);
  } finally {
    cleanup();
  }
});

test('--serve refuses a saved /context dump', () => {
  const { cli, cleanup } = sandbox();
  try {
    assert.throws(() => cli('--serve', '--no-open', join(here, 'fixtures', 'context-interactive.md')), /cannot watch a saved \/context dump/);
  } finally {
    cleanup();
  }
});
