// End-to-end test of --serve: start the live server on a copy of a fixture session, append to its transcript and
// watch the change arrive over SSE; then reuse, staleness after a new /context run, following /clear, replacing and
// handing over to a changed script, and stopping (--stop, idle). The views it serves are in serve-views.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Data, Entry } from '../scripts/lib/types.d.ts';
import { required } from '../test-support/assertions.ts';
import { besideState } from '../scripts/lib/instance.ts';
import { content, fixtureDir, get, line, nodesWithContent, sandbox, subscribe, SUMMARY, tokens, until } from '../test-support/serve-sandbox.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureSession = join(fixtureDir, 'fixture-exact.jsonl');

// The header line of each way the page can drift from its /context snapshot that only a live server can show.
const NEWER_CONTEXT = 'newer /context output: run with --serve again to use it';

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
    // The list: one light row per item, without its text.
    const mine = required((await content(url, 'bucket:Your messages & commands')).body);
    assert.ok(mine.every((x) => typeof x.summary === 'string' && x.tokens >= 0 && !('sections' in x)));
    assert.equal(required(mine.at(-1)).summary, 'And now?', 'the appended message is there');
    assert.ok(!mine.some((x) => SUMMARY.test(x.summary)), 'the compaction summary is not a message');
    // One item in full: a call is its input and its result, together.
    const [call] = required((await content(url, 'calls:mcp__acme__search')).body);
    assert.equal(call.summary, 'docs');
    const full = required((await content(url, 'calls:mcp__acme__search', call.i)).body);
    assert.deepEqual(full.sections.map((x) => x.label), ['Input', 'Result']);
    assert.deepEqual(full.sections[0].input, { q: 'docs' });
    assert.match(required(full.sections[1].text), /^Result line about the fixture docs/);
    assert.equal(tokens(full.sections), call.tokens);
    assert.equal((await content(url, 'calls:no-such-tool')).status, 404);
    assert.equal((await content(url, 'calls:mcp__acme__search', 99)).status, 404);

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
    const cleared = (o: Entry) => line({ sessionId: 'fixture-cleared', ...o });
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
    assert.deepEqual(required((await content(url, 'bucket:Your messages & commands')).body).map((x) => x.summary), ['Again']);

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
const clearedFrom = (from: string, id: string, context: number, prompt = 'Fresh start') => {
  const o = (x: Entry) => line({ sessionId: id, ...x });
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
    assert.ok(model.header.some((h) => h?.startsWith('Claude Code ')), model.header.join(' | '));
    assert.ok(!model.header.some((h) => h?.includes('/clear')), model.header.join(' | '));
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
    const acme = (m: Pick<Data, 'sidebar'>) => m.sidebar.find((s) => s.title === 'Loaded MCP tools by server')?.rows.find((r) => r.name.startsWith('acme'));
    let model = await events.next();
    while (acme(model)?.estimatedTools) model = await events.next();
    assert.equal(required(acme(model)).value, 1700, JSON.stringify(acme(model))); // fetch and search, as /context sizes them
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
    assert.doesNotMatch(cli.stderr('--no-open', '--history', 'none'), OPEN, 'the page gone: a tab');
    assert.equal((await get(url + 'ping')).status, 204); // a hidden page, which pings instead of keeping its stream
    assert.match(cli.stderr('--no-open', '--history', 'none'), OPEN, 'a hidden page');
  } finally {
    cleanup();
  }
});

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
    writeFileSync(script, readFileSync(join(here, '..', 'scripts', 'context-treemap.ts'), 'utf8') + '\n// changed\n');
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

for (const file of ['lib/util.ts', 'page/client.js']) test(`a change to ${file} restarts the server too`, { skip: process.platform === 'win32' }, async () => {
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
  const { transcript, statePath, state, cli, cleanup, script } = sandbox('fixture-request', { copyScript: true, claude: 'echo >> \'' + runs + '\'; /bin/cat \'' + context + '\'' });
  // No /context output in the session, so the categories come from `claude -p /context`.
  writeFileSync(transcript, readFileSync(transcript, 'utf8').split('\n').filter((l) => !l.includes('## Context Usage')).join('\n'));
  const pid = () => state().pid, count = () => readFileSync(runs, 'utf8').length;
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0], first = pid();
    const summary = (await get(url + 'summary')).body;
    assert.equal(count(), 1);
    const original = state(), reader = openSync(statePath, 'r');
    try {
      appendFileSync(script, '\n// changed\n');
      await until(() => pid() !== first);
      // A reader that opened the old state just before handover must see its complete snapshot.
      assert.deepEqual(JSON.parse(readFileSync(reader, 'utf8')), original);
    } finally { closeSync(reader); }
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
  const { state, cli, cleanup } = sandbox('fixture-request', { copyScript: true, claude: 'echo "// changed" >> scripts/context-treemap.ts; /bin/cat \'' + context + '\'' });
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

// A page's transcript rows came with the old server's version: the new server's versions are later, so it fetches
// them all again rather than be told none changed.
test('other arguments replace the server on the same port', async () => {
  const { state, cli, cleanup } = sandbox();
  const pid = () => state().pid;
  const transcript = async (url: string, q: string) => JSON.parse((await get(url + 'transcript?from=0&limit=1' + q)).body);
  try {
    const url = cli('--no-open', '--history', 'none').split('\n')[0];
    const before = pid(), { version } = await transcript(url, '');
    assert.equal(cli('--no-open', '--history', 'project').split('\n')[0], url);
    assert.notEqual(pid(), before, 'a new server process');
    const after = await transcript(url, '&since=' + version);
    assert.ok(after.version > version, 'a later version');
    assert.equal(after.changed, 0, 'every row to fetch again');
    assert.equal((await transcript(url, '&since=' + (after.version + 1))).changed, 0, 'a version it never had: the same');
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

// A hidden page closes its stream and pings instead. A browser may freeze a hidden page, which stops its pings: after
// one, the server waits longer than after its last stream closes, so it is still there when the page is shown again.
test('after a ping the server waits longer before it stops', async () => {
  const env = { CONTEXT_TREEMAP_IDLE_MS: '600', CONTEXT_TREEMAP_PAUSED_IDLE_MS: '2500' };
  const { cli, statePath, cleanup } = sandbox('fixture-exact', { env });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
