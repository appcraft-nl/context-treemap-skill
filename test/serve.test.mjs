// End-to-end test of --serve: start the live server on a copy of a fixture session, append to its transcript and
// watch the change arrive over SSE; then reuse, staleness after a new /context run, and --stop.
// Sealed like the golden tests: fixture HOME, scratch TMPDIR (where the state file goes), a stub `claude` that fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { besideState } from '../scripts/lib/instance.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.mjs');
const fixtureDir = join(here, 'fixtures', 'home', '.claude', 'projects', '-fixture-project');
const fixtureSession = join(fixtureDir, 'fixture-exact.jsonl');

// A scratch HOME holding a copy of one fixture session, which the script runs as the current session.
// `claude`: the stub's shell script after its #! line (default: it fails). `env`: extra environment variables.
// `copyScript`: run a copy of the scripts folder in the sandbox (`script` is its entry), so a test can change it.
function sandbox(session = 'fixture-exact', { claude, env: extraEnv, copyScript } = {}) {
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
const get = (url, headers = {}) => new Promise((res, rej) => {
  request(url, { headers, agent: false }, (r) => { let body = ''; r.setEncoding('utf8').on('data', (c) => { body += c; }).on('end', () => res({ status: r.statusCode, body })); })
    .on('error', rej).end();
});

// An SSE subscription: next() resolves with the next page model's parsed data; `details` holds the last details event;
// `ended` resolves when the server ends the stream.
function subscribe(url) {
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
const content = async (url, key, item) => {
  const r = await get(url + 'content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : ''));
  return { status: r.status, body: JSON.parse(r.body) };
};
// The page model's nodes that have a content key.
const nodesWithContent = (model) => {
  const out = [];
  (function walk(n) { if (n.content) out.push(n); n.children?.forEach(walk); })({ children: model.nodes });
  return out;
};
const tokens = (xs) => xs.reduce((s, x) => s + x.tokens, 0);
const SUMMARY = /^Summary of the earlier conversation/;
// The header line of each way the page can drift from its /context snapshot that only a live server can show.
const NEWER_CONTEXT = 'newer /context output: run with --serve again to use it';

const line = (o) => JSON.stringify({ sessionId: 'fixture-exact', cwd: '/work/fixture-project', timestamp: '2026-01-15T09:03:00.000Z', ...o }) + '\n';

test('--serve pushes transcript changes to the page and stops on --stop', async (t) => {
  const { transcript, statePath, state, cli, cleanup } = sandbox();
  try {
    const [url, ...rest] = cli('--serve', '--no-open', '--history', 'none').split('\n');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.match(rest.join('\n'), /^# Context treemap$/m, 'summary printed after the URL');
    assert.ok(existsSync(statePath));

    const pageRes = await get(url);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.body, /^const LIVE = true;$/m);
    assert.match(pageRes.body, /^let DATA = /m);
    assert.equal((await get(url, { host: 'attacker.example:' + new URL(url).port })).status, 403, 'foreign Host header refused');

    const events = subscribe(url + 'events');
    const first = await events.next();
    assert.match(first.usage, /^30k \//); // the fixture's last reply: 29,990 in + 40 out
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
    const keys = nodesWithContent(second).map((n) => n.content);
    assert.ok(keys.includes('bucket:Your messages & commands') && keys.includes('calls:mcp__acme__search'), 'content keys: ' + keys);
    const json = (key, item) => content(url, key, item);
    // The list: one light row per item, without its text.
    const mine = (await json('bucket:Your messages & commands')).body;
    assert.ok(mine.every((x) => typeof x.summary === 'string' && x.tokens >= 0 && !('sections' in x)));
    assert.equal(mine.at(-1).summary, 'And now?', 'the appended message is there');
    assert.ok(!mine.some((x) => SUMMARY.test(x.summary)), 'the compaction summary is not a message');
    // One item in full: a call is its input and its result, together.
    const [call] = (await json('calls:mcp__acme__search')).body;
    assert.equal(call.summary, 'docs');
    const full = (await json('calls:mcp__acme__search', call.i)).body;
    assert.deepEqual(full.sections.map((x) => x.label), ['Input', 'Result']);
    assert.deepEqual(full.sections[0].input, { q: 'docs' });
    assert.match(full.sections[1].text, /^Result line about the fixture docs/);
    assert.equal(tokens(full.sections), call.tokens);
    assert.equal((await json('calls:no-such-tool')).status, 404);
    assert.equal((await json('calls:mcp__acme__search', 99)).status, 404);

    // Running --serve again with the same arguments reuses the server.
    assert.equal(cli('--serve', '--no-open', '--history', 'none').split('\n')[0], url);

    // A /context run after startup makes the server stale: the page says so, and the next --serve replaces it.
    const ctx = readFileSync(fixtureSession, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .find((o) => typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage'));
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: ctx.message.content } }));
    const third = await events.next();
    assert.equal(third.header.at(-1), NEWER_CONTEXT);
    t.assert.snapshot(third.header); // golden: the header with the newer-/context note
    assert.equal((await get(url + 'summary')).status, 409);
    events.close();
    const pid = state().pid;
    const url2 = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    assert.equal(url2, url, 'the replacement takes the same port');
    assert.notEqual(state().pid, pid, 'the stale server is replaced');
    assert.equal((await get(url + 'summary')).status, 200);

    assert.match(cli('--stop'), /^Stopped the live treemap at /);
    assert.ok(!existsSync(statePath));
    await new Promise((r) => setTimeout(r, 200));
    await assert.rejects(get(url2), 'the server is gone after --stop');
    assert.match(cli('--stop'), /^No live treemap is running/);
  } finally {
    cleanup();
  }
});

test('--serve follows the session that /clear starts', async (t) => {
  const { dir, statePath, statePathOf, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    assert.match((await events.next()).usage, /^30k \//);

    // /clear: a new transcript in the same project, whose derived-from record names this session.
    const cleared = (o) => line({ sessionId: 'fixture-cleared', ...o });
    writeFileSync(join(dir, 'fixture-other.jsonl'), cleared({ type: 'user', message: { role: 'user', content: 'Unrelated session' } }));
    writeFileSync(join(dir, 'fixture-cleared.jsonl'),
      cleared({ type: 'derived-from', v: 1, sessions: [{ type: 'claude_code_session', id: 'fixture-exact', via: 'clear' }] })
      + cleared({ type: 'user', message: { role: 'user', content: 'Fresh start' } })
      + cleared({ type: 'assistant', message: { id: 'c1', role: 'assistant', content: [{ type: 'text', text: 'Hello.' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 19990, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    const after = await events.next();
    assert.match(after.usage, /^20k \//, 'the page shows the new session');

    // The server now belongs to the new session: --serve there reuses it, and the old session has none.
    assert.ok(existsSync(statePathOf('fixture-cleared')) && !existsSync(statePath));
    assert.equal(cli.as('fixture-cleared')('--serve', '--no-open', '--history', 'none').split('\n')[0], url);

    // It keeps following the new transcript.
    appendFileSync(join(dir, 'fixture-cleared.jsonl'), cleared({ type: 'user', message: { role: 'user', content: 'Again' } })
      + cleared({ type: 'assistant', message: { id: 'c2', role: 'assistant', content: [{ type: 'text', text: 'Hi.' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 20010, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    await events.next();
    // Only the new session's messages: the first prompt is in its baseline, and nothing comes from the old one.
    assert.deepEqual((await content(url, 'bucket:Your messages & commands')).body.map((x) => x.summary), ['Again']);

    // The categories still come from the old session's /context: the header says so, but a new server would read the
    // same snapshot, so /summary doesn't ask for one. A /context run in the new session does.
    assert.ok(after.header.includes('following the session /clear started; start categories from the earlier /context'), after.header.join(' | '));
    t.assert.snapshot(after.header); // golden: the header with the /clear note
    assert.equal((await get(url + 'summary')).status, 200);
    const ctx = readFileSync(fixtureSession, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .find((o) => typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage'));
    appendFileSync(join(dir, 'fixture-cleared.jsonl'), cleared({ type: 'user', message: { role: 'user', content: ctx.message.content } }));
    const newer = (await events.next()).header;
    assert.equal(newer.at(-1), NEWER_CONTEXT);
    t.assert.snapshot(newer); // golden: both notes, after /clear
    assert.equal((await get(url + 'summary')).status, 409);
    events.close();
  } finally {
    cleanup();
  }
});

// A session `id` that /clear started from session `from`, with one exchange whose reply saw `context` tokens.
const clearedFrom = (from, id, context, prompt = 'Fresh start') => {
  const o = (x) => line({ sessionId: id, ...x });
  return o({ type: 'derived-from', v: 1, sessions: [{ type: 'claude_code_session', id: from, via: 'clear' }] })
    + o({ type: 'user', message: { role: 'user', content: prompt } })
    + o({ type: 'assistant', message: { id: id + '-r', role: 'assistant', content: [{ type: 'text', text: 'Hello.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: context - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } });
};

test('--serve follows two /clears in a row, even between two polls', async () => {
  const { dir, statePath, statePathOf, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    assert.match((await events.next()).usage, /^30k \//);
    // The second session's transcript is written first, so one listing of the folder finds the third before the second.
    writeFileSync(join(dir, 'fixture-third.jsonl'), clearedFrom('fixture-second', 'fixture-third', 15000));
    writeFileSync(join(dir, 'fixture-second.jsonl'), clearedFrom('fixture-exact', 'fixture-second', 20000));
    let model = await events.next();
    if (/^20k \//.test(model.usage)) model = await events.next(); // it may pass through the second on the way
    assert.match(model.usage, /^15k \//, 'the page shows the newest session');
    assert.ok(existsSync(statePathOf('fixture-third')) && !existsSync(statePathOf('fixture-second')) && !existsSync(statePath));
    events.close();
  } finally {
    cleanup();
  }
});

test('--serve reads a transcript again when it is rewritten after a /clear', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    const file = join(dir, 'fixture-cleared.jsonl');
    writeFileSync(file, clearedFrom('fixture-exact', 'fixture-cleared', 20000, 'A long first prompt that the rewrite drops'));
    assert.match((await events.next()).usage, /^20k \//);
    writeFileSync(file, clearedFrom('fixture-exact', 'fixture-cleared', 12000, 'Short'));
    assert.match((await events.next()).usage, /^12k \//, 'the shorter rewrite is read from the start');
    events.close();
  } finally {
    cleanup();
  }
});

test('after /clear, a session with a recorded first request needs no note about the start', async () => {
  const { dir, statePathOf, cli, cleanup } = sandbox('fixture-request');
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    // The new session records its own first request; it has not run /context.
    const lines = readFileSync(join(fixtureDir, 'fixture-request.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((o) => !(typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage')))
      .map((o) => JSON.stringify({ ...o, sessionId: 'fixture-cleared' }) + '\n');
    writeFileSync(join(dir, 'fixture-cleared.jsonl'), line({ sessionId: 'fixture-cleared', type: 'derived-from', v: 1,
      sessions: [{ type: 'claude_code_session', id: 'fixture-request', via: 'clear' }] }) + lines.join(''));
    const model = await events.next();
    assert.ok(existsSync(statePathOf('fixture-cleared')), 'the server switched to the new session');
    assert.ok(model.header.some((h) => h.startsWith('Claude Code ')), model.header.join(' | '));
    assert.ok(!model.header.some((h) => h.includes('/clear')), model.header.join(' | '));
    assert.equal((await get(url + 'summary')).status, 200);
    events.close();
  } finally {
    cleanup();
  }
});

// `claude -p /context` can run before a slow MCP server connects. The server then checks again in the background and
// takes a later run that lists the server, so its estimated (≈) sizes become /context's own.
test('a server `claude -p /context` missed is sized by a later run in the background', { skip: process.platform === 'win32' }, async () => {
  const full = join(here, 'fixtures', 'context-print.md');
  // The first run misses acme, whose fetch tool the first request sent in full; later runs list it.
  const scratch = mkdtempSync(join(tmpdir(), 'ctx-treemap-partial-')), partial = join(scratch, 'context.md');
  writeFileSync(partial, readFileSync(full, 'utf8').split('\n').filter((l) => !l.includes('mcp__acme__')).join('\n'));
  const claude = 'if [ -e "$TMPDIR/ran" ]; then /bin/cat \'' + full + '\'; else : > "$TMPDIR/ran"; /bin/cat \'' + partial + '\'; fi';
  const { cli, cleanup } = sandbox('fixture-request', { claude, env: { CONTEXT_TREEMAP_RECHECK_MS: '50' } });
  try {
    const out = cli('--serve', '--fresh', '--no-open', '--history', 'none');
    const url = out.split('\n')[0];
    assert.match(out, /- acme · 1 tools: ≈/);
    const events = subscribe(url + 'events');
    const acme = (m) => m.sidebar.find((s) => s.title === 'Loaded MCP tools by server')?.rows.find((r) => r.name.startsWith('acme'));
    let model = await events.next();
    while (acme(model)?.estimatedTools) model = await events.next();
    assert.equal(acme(model).value, 1700, JSON.stringify(acme(model))); // fetch and search, as /context sizes them
    assert.match((await get(url + 'summary')).body, /- acme · 2 tools: 1\.7k\n/);
    events.close();
  } finally {
    cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Some servers never connect for `claude -p`: a server restarted in the same session doesn't check again for them.
test('a server that missed the same MCP servers before does not recheck them', { skip: process.platform === 'win32' }, async () => {
  // Every run misses acme, whose fetch tool the first request sent in full; each run is counted.
  const scratch = mkdtempSync(join(tmpdir(), 'ctx-treemap-partial-')), partial = join(scratch, 'context.md');
  writeFileSync(partial, readFileSync(join(here, 'fixtures', 'context-print.md'), 'utf8').split('\n').filter((l) => !l.includes('mcp__acme__')).join('\n'));
  const runs = join(scratch, 'runs');
  const { cli, cleanup } = sandbox('fixture-request', { claude: 'echo >> \'' + runs + '\'; /bin/cat \'' + partial + '\'', env: { CONTEXT_TREEMAP_RECHECK_MS: '50' } });
  const count = () => (existsSync(runs) ? readFileSync(runs, 'utf8').length : 0);
  const settle = async () => { // until no run has started for a while
    for (let n = -1; n !== count(); await new Promise((r) => setTimeout(r, 600))) n = count();
    return count();
  };
  try {
    cli('--serve', '--fresh', '--no-open', '--history', 'none');
    assert.equal(await settle(), 3, 'the first run and two rechecks');
    cli('--stop');
    cli('--serve', '--fresh', '--no-open', '--history', 'none');
    assert.equal(await settle(), 4, 'only the first run of the new server');
  } finally {
    cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('inside a session the live page is the default; --static writes a file', async () => {
  const { statePath, cli, cleanup } = sandbox();
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.ok(existsSync(statePath));
    assert.equal(cli('--serve', '--no-open', '--history', 'none').split('\n')[0], url, '--serve reuses the default server');

    const file = cli('--static', '--no-open', '--history', 'none').split('\n')[0];
    assert.match(file, /context-treemap\.html$/);
    assert.match(readFileSync(file, 'utf8'), /^const LIVE = false;$/m);
    assert.throws(() => cli('--serve', '--static', '--no-open'), /--serve and --static/);
  } finally {
    cleanup();
  }
});

test('a server of another script version is replaced on the same port, so an open page reconnects', async () => {
  const { statePath, state, cli, cleanup } = sandbox();
  const pid = () => state().pid;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    const before = pid();
    // As if it ran an older version of the script: its key names another script hash.
    const key = JSON.parse(state().key);
    writeFileSync(statePath, JSON.stringify({ ...state(), key: JSON.stringify(['0'.repeat(40), ...key.slice(1)]) }));
    assert.equal(cli('--no-open', '--history', 'none').split('\n')[0], url, 'same URL after an update');
    const after = pid();
    assert.notEqual(after, before, 'a new server process');
    assert.throws(() => process.kill(before, 0), 'the old server is gone');
    const sub = subscribe(url + 'events');
    try { assert.ok((await sub.next()).nodes.length); } finally { sub.close(); }
    assert.equal(cli('--no-open', '--history', 'none').split('\n')[0], url, 'the same version reuses it');
    assert.equal(pid(), after);
  } finally {
    cleanup();
  }
});

// Each run opens the page in a browser, unless the server it reuses, or replaces on the same port, already has a page
// open: that page stays (or reconnects), and the run does not add a tab to it.
test('a run does not open another tab for a server whose page is open', async () => {
  const { statePath, state, cli, cleanup } = sandbox();
  const OPEN = /already open in a browser/;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    assert.doesNotMatch(cli.stderr('--no-open', '--history', 'none'), OPEN, 'no page open: a tab');
    const sub = subscribe(url + 'events');
    try {
      await sub.next();
      assert.match(cli.stderr('--no-open', '--history', 'none'), OPEN, 'reused');
      const key = JSON.parse(state().key); // as if it ran an older version: the run replaces it on the same port
      writeFileSync(statePath, JSON.stringify({ ...state(), key: JSON.stringify(['0'.repeat(40), ...key.slice(1)]) }));
      assert.match(cli.stderr('--no-open', '--history', 'none'), OPEN, 'replaced');
    } finally { sub.close(); }
  } finally {
    cleanup();
  }
});

// Waits until `check` returns true, for up to `ms`.
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 50)))
    if (Date.now() > end) throw new Error('timed out');
}

test('the server restarts by itself when its script changes, and tells the page the new version', { skip: process.platform === 'win32' }, async () => {
  const { statePath, state, cli, cleanup, script } = sandbox('fixture-exact', { copyScript: true });
  const pid = () => state().pid;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0], first = pid();
    const events = subscribe(url + 'events');
    await events.next();
    const build = events.build;
    assert.match(build ?? '', /^[0-9a-f]{40}$/, 'the stream starts with the script version');

    // A save that doesn't parse leaves the server running.
    appendFileSync(script, '\nthis is not ( javascript\n');
    await until(() => readFileSync(besideState(statePath, '.log'), 'utf8').includes('did not start a server'));
    assert.equal(pid(), first, 'a broken script keeps the old server');
    assert.equal((await get(url + 'summary')).status, 200);

    // Fixing it starts a new server on the same port, which tells the page its new version.
    writeFileSync(script, readFileSync(join(here, '..', 'scripts', 'context-treemap.mjs'), 'utf8') + '\n// changed\n');
    await until(() => pid() !== first);
    events.close();
    assert.equal(state().url, url, 'same URL');
    const again = subscribe(url + 'events');
    try { await again.next(); assert.ok(again.build && again.build !== build, 'a new version'); } finally { again.close(); }
    assert.throws(() => process.kill(first, 0), 'the old server is gone');
  } finally {
    cleanup();
  }
});

for (const file of ['lib/util.mjs', 'page/client.js']) test(`a change to ${file} restarts the server too`, { skip: process.platform === 'win32' }, async () => {
  const { state, cli, cleanup, script } = sandbox('fixture-exact', { copyScript: true });
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0], first = state().pid;
    const events = subscribe(url + 'events');
    await events.next();
    const build = events.build;
    events.close();
    appendFileSync(join(dirname(script), file), '\n// changed\n');
    await until(() => state().pid !== first);
    assert.equal(state().url, url, 'same URL');
    const again = subscribe(url + 'events');
    try { await again.next(); assert.ok(again.build && again.build !== build, 'a new version'); } finally { again.close(); }
  } finally {
    cleanup();
  }
});

test('a new server of the session reuses the `claude -p /context` output, until --fresh or --stop', { skip: process.platform === 'win32' }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ctx-treemap-handover-')), runs = join(scratch, 'runs');
  const context = join(here, 'fixtures', 'context-print.md');
  const { transcript, state, cli, cleanup, script } = sandbox('fixture-request', { copyScript: true, claude: 'echo >> \'' + runs + '\'; /bin/cat \'' + context + '\'' });
  // No /context output in the session, so the categories come from `claude -p /context`.
  writeFileSync(transcript, readFileSync(transcript, 'utf8').split('\n').filter((l) => !l.includes('## Context Usage')).join('\n'));
  const pid = () => state().pid, count = () => readFileSync(runs, 'utf8').length;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0], first = pid();
    const summary = (await get(url + 'summary')).body;
    assert.equal(count(), 1);
    appendFileSync(script, '\n// changed\n');
    await until(() => pid() !== first);
    assert.equal(count(), 1, 'no second `claude -p /context` after the script changed');
    assert.equal((await get(url + 'summary')).body, summary, 'the same page');
    const second = pid();
    cli('--no-open', '--history', 'project'); // other arguments: the launcher replaces the server
    assert.notEqual(pid(), second, 'a new server process');
    assert.equal(count(), 1, 'no second `claude -p /context` for other arguments');
    cli('--fresh', '--no-open', '--history', 'none');
    assert.equal(count(), 2, 'an explicit --fresh measures again');
    cli('--stop');
    cli('--no-open', '--history', 'none');
    assert.equal(count(), 3, '--stop forgets it');
  } finally {
    cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a script change while the server starts is picked up', { skip: process.platform === 'win32' }, async () => {
  const context = join(here, 'fixtures', 'context-print.md');
  // `claude -p /context` runs while the server starts; this one changes the script meanwhile (the server's cwd).
  const { state, cli, cleanup } = sandbox('fixture-request', { copyScript: true, claude: 'echo "// changed" >> scripts/context-treemap.mjs; /bin/cat \'' + context + '\'' });
  try {
    cli('--fresh', '--no-open', '--history', 'none');
    const first = state().pid;
    await until(() => state().pid !== first);
  } finally {
    cleanup();
  }
});

test('a run while the server hands over to a changed script waits for it', { skip: process.platform === 'win32' }, async () => {
  const { state, cli, cleanup, script } = sandbox('fixture-exact', { copyScript: true });
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0], first = state().pid;
    // The new version's server takes 2s to start, so the run below comes while the handover is under way.
    writeFileSync(script, readFileSync(script, 'utf8').replace('\n', "\nif (process.env.CONTEXT_TREEMAP_SERVER === '1') await new Promise((r) => setTimeout(r, 2000));\n"));
    await until(() => state().handingOver);
    assert.equal(cli('--no-open', '--history', 'none').split('\n')[0], url, 'the same URL');
    const second = state().pid;
    assert.notEqual(second, first);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(state().pid, second, 'one new server: the run reused the one the handover started');
    assert.equal(state().url, url);
    assert.equal((await get(url + 'summary')).status, 200);
  } finally {
    cleanup();
  }
});

test('after /clear, a server that hands over to a changed script keeps following the new session', { skip: process.platform === 'win32' }, async () => {
  const { dir, statePath, statePathOf, cli, cleanup, script } = sandbox('fixture-exact', { copyScript: true });
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    writeFileSync(join(dir, 'fixture-cleared.jsonl'), clearedFrom('fixture-exact', 'fixture-cleared', 20000));
    await until(() => existsSync(statePathOf('fixture-cleared')));
    const first = JSON.parse(readFileSync(statePathOf('fixture-cleared'), 'utf8')).pid;
    appendFileSync(script, '\n// changed\n');
    await until(() => { try { return JSON.parse(readFileSync(statePathOf('fixture-cleared'), 'utf8')).pid !== first; } catch { return false; } });
    assert.ok(!existsSync(statePath), 'not back on the old session');
    const events = subscribe(url + 'events');
    try { assert.match((await events.next()).usage, /^20k \//, 'the page shows the new session'); } finally { events.close(); }
  } finally {
    cleanup();
  }
});

test('other arguments replace the server on the same port', async () => {
  const { state, cli, cleanup } = sandbox();
  const pid = () => state().pid;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    const before = pid();
    assert.equal(cli('--no-open', '--history', 'project').split('\n')[0], url);
    assert.notEqual(pid(), before, 'a new server process');
  } finally {
    cleanup();
  }
});

test('a model switch shows on the live page but does not make /summary ask for a new server', async (t) => {
  const { transcript, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'Switched' } })
      + line({ type: 'assistant', message: { id: 'm8', model: 'other-model', role: 'assistant', content: [{ type: 'text', text: 'Yes.' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    const model = await events.next(), switched = model.header;
    assert.equal(model.main.model, 'other-model', 'the picker names the new model');
    assert.equal(switched.at(-1), 'model changed since /context (was fixture-model): the window size may differ; run /context, then the treemap again');
    t.assert.snapshot(switched); // golden: the header with the model note
    assert.equal((await get(url + 'summary')).status, 200, 'a new server would read the same /context');
    events.close();
  } finally {
    cleanup();
  }
});

// Subagents write transcripts of their own under <session>/subagents/; the page lists them and can show each one.
test('--serve lists subagents as they start, and serves each one\'s own model and content', async (t) => {
  const { dir, transcript, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    assert.deepEqual((await events.next()).agents, []);
    // The Agent call that starts it.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm9', role: 'assistant', content: [{ type: 'tool_use', id: 'tu-agent', name: 'Agent',
      input: { description: 'Review lint setup', prompt: 'Review the lint setup.' } }], usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 20 } } })
      + line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-agent', content: 'Async agent launched.' }] } }));
    await events.next();
    assert.equal((await get(url + 'events?agent=a1')).status, 404, 'no such agent yet');

    // An agent starts: its transcript and meta appear next to the session's.
    const agents = join(dir, 'fixture-exact', 'subagents'), from = join(fixtureDir, 'fixture-request', 'subagents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'agent-a1.meta.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(from, 'agent-a1.meta.json'), 'utf8')), toolUseId: 'tu-agent' }));
    const agentFile = join(agents, 'agent-a1.jsonl'), lines = readFileSync(join(from, 'agent-a1.jsonl'), 'utf8').split('\n').filter(Boolean);
    writeFileSync(agentFile, lines.slice(0, -1).join('\n') + '\n'); // its last reply is still to come
    const listed = await events.next();
    assert.deepEqual(listed.agents.map((a) => [a.id, a.name]), [['a1', 'lint-review']]);
    assert.deepEqual(listed.sidebar.find((s) => s.title === 'Subagents').rows.map((r) => r.agent), ['a1']);

    // The agent's own view: its window, its start split, the header names it; the session's history is left out.
    const agent = subscribe(url + 'events?agent=a1');
    const first = await agent.next();
    assert.equal(first.agent, 'a1');
    assert.match(first.usage, /^12k \//);
    assert.ok(!first.header.some((h) => h.includes('lint-review')), 'the picker names the agent: ' + first.header.join(' | '));
    assert.equal(first.main.usage, listed.main.usage, 'the picker\'s main entry as the session\'s page has it');
    assert.match(first.asOf, /^exact, last reply at /);
    t.assert.snapshot(first.header); // golden: an agent's header
    assert.ok(first.nodes.some((n) => n.name === 'System prompt'), 'the agent\'s start split');
    // Only what describes the agent: not the session's MCP servers, deferred tools or skills from its /context.
    assert.ok(!first.nodes.some((n) => n.deferred), first.nodes.map((n) => n.name).join(', '));
    assert.deepEqual(first.sidebar.map((s) => s.title), ['Categories', 'Not in context', 'Messages', 'Subagents']);
    assert.ok(agent.details['tool:Read'], 'the agent\'s own tool details');
    // Content comes from the agent's transcript.
    const calls = await get(url + 'content?agent=a1&key=' + encodeURIComponent('calls:Read'));
    assert.equal(calls.status, 200);
    assert.match(JSON.parse(calls.body)[0].summary, /^\.eslintrc\.json/);
    assert.equal((await get(url + 'content?agent=nope&key=calls:Read')).status, 404);
    // In the session, the Agent call names the agent it started, in the list and in full.
    const [started] = (await content(url, 'calls:Agent')).body;
    assert.equal(started.agent, 'a1');
    assert.equal((await content(url, 'calls:Agent', started.i)).body.agent, 'a1');

    // Its next reply reaches the agent's page, and the session's page sees its new size.
    appendFileSync(agentFile, lines.at(-1) + '\n');
    assert.match((await agent.next()).usage, /^13k \//);
    assert.equal((await events.next()).agents[0].usage, '13k (6%)');
    // The session grows and the agent doesn't: the agent's page still gets the picker's new main entry.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm10', role: 'assistant', content: [{ type: 'text', text: 'Waiting.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    const grown = await events.next(), same = await agent.next();
    assert.notEqual(grown.main.usage, listed.main.usage);
    assert.equal(same.main.usage, grown.main.usage);
    assert.match(same.usage, /^13k \//, 'the agent as it was');

    // The agent starts one of its own: its Agent call names the nested agent, which is listed under it.
    const sidechain = { isSidechain: true, agentId: 'a1', sessionId: 'fixture-request', timestamp: '2026-01-15T09:01:30.000Z' };
    appendFileSync(agentFile, line({ ...sidechain, type: 'assistant', message: { id: 'am3', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'atu-nested', name: 'Agent', input: { description: 'Reply nested', prompt: 'Reply with: nested!' } }],
      usage: { input_tokens: 10, cache_read_input_tokens: 12600, cache_creation_input_tokens: 0, output_tokens: 20 } } }));
    await agent.next();
    for (const f of ['agent-a2.meta.json', 'agent-a2.jsonl']) writeFileSync(join(agents, f), readFileSync(join(from, f)));
    let nested;
    do nested = await events.next(); while (nested.agents.length < 2);
    assert.deepEqual(nested.agents.map((a) => [a.id, a.parent ?? null, a.depth]), [['a1', null, 1], ['a2', 'a1', 2]]);
    const [inAgent] = JSON.parse((await get(url + 'content?agent=a1&key=' + encodeURIComponent('calls:Agent'))).body);
    assert.equal(inAgent.agent, 'a2');
    agent.close(); events.close();
  } finally {
    cleanup();
  }
});

// Copies the fixture agent a1 into the sandbox session as agent `id`, with only the transcript lines `keep` picks.
const fixtureAgent = (dir, id, keep = () => true) => {
  const agents = join(dir, 'fixture-exact', 'subagents'), from = join(fixtureDir, 'fixture-request', 'subagents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'agent-' + id + '.meta.json'), readFileSync(join(from, 'agent-a1.meta.json')));
  const lines = readFileSync(join(from, 'agent-a1.jsonl'), 'utf8').split('\n').filter(Boolean);
  writeFileSync(join(agents, 'agent-' + id + '.jsonl'), lines.filter((l, i) => keep(JSON.parse(l), i)).join('\n') + '\n');
  return agents;
};
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' within ' + ms + 'ms')), ms))]);

test('a subagent that is gone ends its page\'s stream, and its view is not served any more', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    const agents = fixtureAgent(dir, 'a1');
    while (!(await events.next()).agents.length);
    const agent = subscribe(url + 'events?agent=a1');
    await agent.next();
    rmSync(agents, { recursive: true }); // as after /clear: the session followed now has no such agent
    while ((await events.next()).agents.length);
    await within(agent.ended, 4000, 'the agent\'s stream did not end');
    assert.equal((await get(url + 'events?agent=a1')).status, 404, 'a reconnecting page goes back to the session');
    events.close();
  } finally {
    cleanup();
  }
});

// Without a recorded first request (none sent yet, or an older Claude Code), an agent's start is not the session's.
test('an agent without a recorded first request shows only its own context, not the session\'s start categories', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    fixtureAgent(dir, 'a1', (o, i) => i === 0); // only its prompt: no reply yet, estimated
    fixtureAgent(dir, 'a3', (o) => !o.type.startsWith('api-request')); // replies, but no request records: exact
    let listed;
    do listed = await events.next(); while (listed.agents.length < 2);
    const own = new Set(['Messages', 'At start', 'Tools loaded this session', 'Free space', 'Autocompact buffer']);
    for (const id of ['a1', 'a3']) {
      const sub = subscribe(url + 'events?agent=' + id), model = await sub.next();
      sub.close();
      const names = model.nodes.map((n) => n.name);
      assert.deepEqual(names.filter((n) => !own.has(n)), [], id + ': ' + names.join(', '));
      const size = listed.agents.find((a) => a.id === id).usage.split(' (')[0];
      assert.equal(model.usage.split(' / ')[0], size, id + ': the treemap\'s total is the size the picker gives');
    }
    const exact = subscribe(url + 'events?agent=a3'), a3 = await exact.next();
    exact.close();
    assert.equal(a3.nodes.find((n) => n.name === 'At start')?.value, 12000, 'the context at its first reply, as one tile');
    events.close();
  } finally {
    cleanup();
  }
});

// The session's skill listing names where a skill comes from; an agent that calls the skill shows that as well, though
// its sidebar leaves the session's skills out.
test('a skill an agent calls shows where it comes from, as in the session', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    cpSync(join(here, 'fixtures', 'skills'), join(dir, '..', '..', 'skills'), { recursive: true }); // the user's skills
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    const agents = fixtureAgent(dir, 'a1');
    const sidechain = { isSidechain: true, agentId: 'a1', sessionId: 'fixture-request', timestamp: '2026-01-15T09:01:30.000Z' };
    appendFileSync(join(agents, 'agent-a1.jsonl'), line({ ...sidechain, type: 'assistant', message: { id: 'am3', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'atu-skill', name: 'Skill', input: { skill: 'demo-skill' } }],
      usage: { input_tokens: 10, cache_read_input_tokens: 12600, cache_creation_input_tokens: 0, output_tokens: 20 } } })
      + line({ ...sidechain, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'atu-skill', content: [{ type: 'text', text: 'Launching skill: demo-skill' }] }] } }));
    while (!(await events.next()).agents.length);
    const source = events.details['skill:demo-skill']?.source;
    assert.ok(source, 'the session lists demo-skill with its source');
    const agent = subscribe(url + 'events?agent=a1'), model = await agent.next();
    agent.close(); events.close();
    assert.equal(agent.details['skill:demo-skill']?.source, source);
    assert.ok(!model.sidebar.some((s) => s.title === 'Heaviest skills'), model.sidebar.map((s) => s.title).join(', '));
  } finally {
    cleanup();
  }
});

// The project's other transcripts are earlier sessions: the picker lists them, and each is served from its transcript
// with its own subagents, but never as the current session.
test('--serve lists the project\'s earlier sessions and serves each one, with its subagents', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    copyFileSync(join(fixtureDir, 'fixture-request.jsonl'), join(dir, 'fixture-request.jsonl'));
    cpSync(join(fixtureDir, 'fixture-request'), join(dir, 'fixture-request'), { recursive: true });
    copyFileSync(join(fixtureDir, 'fixture-estimate.jsonl'), join(dir, 'fixture-estimate.jsonl'));
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    const main = await events.next();
    assert.equal(main.session, null);
    assert.deepEqual(main.sessions.map((s) => s.id).sort(), ['fixture-estimate', 'fixture-request'], 'the current session is not listed');
    const request = main.sessions.find((s) => s.id === 'fixture-request');
    assert.ok(request.prompt && request.time, JSON.stringify(request));
    assert.deepEqual(request.agents.map((a) => [a.id, a.depth]), [['a1', 1], ['a2', 2]]);

    // An earlier session: its own start split, its own subagents, the picker as the current session's page has it.
    const earlier = subscribe(url + 'events?session=fixture-request'), model = await earlier.next();
    earlier.close();
    assert.equal(model.session, 'fixture-request');
    assert.equal(model.agent, null);
    assert.deepEqual(model.sessions, main.sessions);
    assert.deepEqual(model.main, main.main);
    assert.ok(!model.header.includes('earlier session, not live'));
    assert.ok(model.nodes.some((n) => n.name === 'System prompt'), 'the start split from its recorded first request');
    assert.deepEqual(model.sidebar.find((s) => s.title === 'Subagents').rows.map((r) => r.agent), ['a1', 'a2']);
    const calls = await get(url + 'content?session=fixture-request&key=' + encodeURIComponent('bucket:Your messages & commands'));
    assert.equal(calls.status, 200);
    assert.ok(JSON.parse(calls.body).length);

    // One of its subagents.
    const agent = subscribe(url + 'events?session=fixture-request&agent=a1'), agentModel = await agent.next();
    agent.close();
    assert.equal(agentModel.session, 'fixture-request');
    assert.equal(agentModel.agent, 'a1');
    assert.ok(!agentModel.header.includes('earlier session, not live'));
    assert.match(agentModel.usage, /^13k \//);
    assert.equal((await get(url + 'content?session=fixture-request&agent=a1&key=' + encodeURIComponent('calls:Read'))).status, 200);

    // Without a recorded first request: one "At start" tile, none of the current session's /context categories.
    const est = subscribe(url + 'events?session=fixture-estimate'), estModel = await est.next();
    est.close();
    const own = new Set(['Messages', 'At start', 'Tools loaded this session', 'Free space', 'Autocompact buffer']);
    assert.deepEqual(estModel.nodes.map((n) => n.name).filter((n) => !own.has(n)), []);

    for (const q of ['session=nope', 'session=fixture-exact', 'session=..%2Ffixture-exact', 'session=fixture-request&agent=nope'])
      assert.equal((await get(url + 'events?' + q)).status, 404, q);
    assert.equal((await get(url + 'content?session=nope&key=calls:Read')).status, 404);
    events.close();
  } finally {
    cleanup();
  }
});

// The transcript view: every entry in order, a page at a time, one row in full, a subagent's own; the rows grow with the
// transcript.
test('--serve serves the transcript as rows, in pages, in full, and per subagent', async () => {
  const { dir, transcript, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const json = async (q) => { const r = await get(url + 'transcript?' + q); return { status: r.status, body: JSON.parse(r.body) }; };
    const all = (await json('from=0&limit=500')).body;
    assert.equal(all.total, all.rows.length);
    assert.equal(all.file, 'fixture-exact', 'the transcript the rows are of');
    assert.equal((await json('from=0')).body.version, all.version, 'not rebuilt while the transcript stays the same');
    const page = (await json('from=5&limit=3')).body;
    assert.equal(page.total, all.total);
    assert.deepEqual(page.rows, all.rows.slice(5, 8));
    const call = all.rows.find((r) => r.kind === 'call' && r.key);
    const full = (await json('entry=' + call.i)).body;
    assert.equal(full.sections[0].label, 'Input');
    assert.equal(full.summary, call.summary);
    assert.equal((await json('entry=' + all.total)).status, 404);
    assert.equal((await json('entry=x')).status, 404);

    // A new reply is a new row at the end.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm7', role: 'assistant', content: [{ type: 'text', text: 'One more.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 60 } } }));
    let grown;
    await until(async () => (grown = (await json('from=0')).body).total === all.total + 1);
    assert.equal(grown.rows.at(-1).summary, 'One more.');
    assert.equal(grown.version, all.version, 'rows added at the end change none the page has');
    assert.equal((await json('from=0&since=' + all.version)).body.changed, grown.total, 'none changed since');
    // A prompt is sized ≈ until the reply after it says what it added: that changes a row the page may have.
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'And one more?' } }));
    await until(async () => (grown = (await json('from=0')).body).total === all.total + 2);
    const prompt = grown.total - 1;
    assert.equal(grown.rows[prompt].key, undefined, 'not counted yet');
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm8', role: 'assistant', content: [{ type: 'text', text: 'Sure.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 30200, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    let counted;
    await until(async () => (counted = (await json('from=0&since=' + grown.version)).body).total === all.total + 3);
    assert.ok(counted.rows[prompt].key, 'counted now');
    assert.notEqual(counted.version, grown.version, 'a row the page has changed');
    assert.equal(counted.changed, prompt, 'the first row that changed');
    assert.equal((await json('from=0&since=' + all.version)).body.changed, prompt, 'since an older build, too');
    assert.equal((await json('from=0&since=-1')).body.changed, 0, 'a build it no longer knows: every row');
    assert.equal((await json('from=0')).body.changed, undefined, 'only when asked');
    grown = counted;
    // Search: the rows whose text holds the query, of the build the page has.
    const found = (await json('q=one%20MORE')).body;
    assert.deepEqual(found.hits, [prompt - 1, prompt], 'the reply and the prompt after it');
    assert.equal(found.version, grown.version);
    assert.deepEqual((await json('q=')).body.hits, []);

    fixtureAgent(dir, 'a1');
    let agent;
    await until(async () => (agent = await json('agent=a1')).status === 200);
    assert.ok(agent.body.rows.some((r) => r.kind === 'call' && r.tool === 'Read'), 'the agent\'s own transcript');
    assert.equal((await json('agent=nope')).status, 404);
    assert.equal((await json('session=nope')).status, 404);
  } finally {
    cleanup();
  }
});

// A hidden page closes its stream and pings instead. A browser may freeze a hidden page, which stops its pings: after
// one, the server waits longer than after its last stream closes, so it is still there when the page is shown again.
test('after a ping the server waits longer before it stops', async () => {
  const env = { CONTEXT_TREEMAP_IDLE_MS: '600', CONTEXT_TREEMAP_PAUSED_IDLE_MS: '2500' };
  const { cli, statePath, cleanup } = sandbox('fixture-exact', { env });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    assert.equal((await get(url + 'alive')).status, 204, 'a page asking whether the server is there');
    await sleep(900);
    assert.ok(!existsSync(statePath), 'which keeps it no longer');
    const again = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    assert.equal((await get(again + 'ping')).status, 204);
    await sleep(1500);
    assert.ok(existsSync(statePath), 'still running well past its idle time');
    await sleep(2000);
    assert.ok(!existsSync(statePath), 'stopped once the wait after the ping passed');
    await assert.rejects(get(url));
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

// Each fixture session on one live server: what the dialog lists for a tile agrees with how the split counted it.
// `summaryAt`: the only content key that lists the compaction summary. Without usage figures it is one of your
// messages; with a recorded first request it is its own category; with usage figures but no recorded request it is
// part of the baseline ("Other at start"), which lists nothing.
const SESSIONS = {
  'fixture-exact': { summaryAt: [], skill: 'demo-skill' },
  'fixture-estimate': { summaryAt: ['bucket:Your messages & commands'] },
  'fixture-request': { summaryAt: ['start:Compaction summary'] },
};
for (const [session, { summaryAt, skill }] of Object.entries(SESSIONS)) {
  test('the content view lists what each tile counts (' + session + ')', async () => {
    const { cli, cleanup } = sandbox(session);
    try {
      const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
      const events = subscribe(url + 'events'), model = await events.next();
      events.close();
      const nodes = nodesWithContent(model), lists = new Map();
      assert.ok(nodes.length, 'no content keys');
      for (const n of nodes) lists.set(n.content, (await content(url, n.content)).body ?? []);

      // The items behind each tile add up to its value, within rounding.
      for (const n of nodes) {
        const total = tokens(lists.get(n.content));
        assert.ok(Math.abs(total - n.value) <= Math.max(1, lists.get(n.content).length), n.content + ': items add up to ' + total + ', tile is ' + n.value);
      }
      // The compaction summary is listed under the tile that counts it.
      assert.deepEqual([...lists].filter(([, list]) => list.some((x) => SUMMARY.test(x.summary))).map(([key]) => key), summaryAt);
      // A skill call is listed under its skill.
      if (skill) {
        const node = nodes.find((n) => n.content === 'calls:Skill › ' + skill);
        assert.ok(node, 'no content key for the skill call');
        const [call] = lists.get(node.content);
        assert.equal(call.summary, skill);
        const full = (await content(url, node.content, call.i)).body;
        assert.equal(full.sections[0].input.skill, skill);
        assert.equal(tokens(full.sections), node.value);
      }
    } finally {
      cleanup();
    }
  });
}
