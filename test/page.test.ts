// Browser-side page startup, session picker, zoom and live stream behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage } from '../test-support/page-harness.ts';
import { earlier, run } from '../test-support/page-fixtures.ts';
import type { MockEvent } from '../test-support/page-harness.ts';

test('the page starts without errors: static, live, and live on a nested subagent', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.ok(data.agents.some((a) => a.depth > 1), 'the fixture has a nested agent');
  for (const [live, hash] of [[false, ''], [true, ''], [true, '#agent=a2'], [true, '#path=Messages']] as const)
    assert.deepEqual(loadPage(data, { live, hash }).errors.map(String), [], (live ? 'live' : 'static') + ' page at "' + hash + '"');
});

test('the browser title identifies the project and falls back when it is unknown', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  for (const live of [false, true]) {
    const p = loadPage({ ...data, project: 'my-project' }, { live });
    assert.equal(Reflect.get(p.document, 'title'), 'my-project · Context treemap');
    const fallback = loadPage({ ...data, project: null }, { live });
    assert.equal(Reflect.get(fallback.document, 'title'), 'Context treemap');
    if (live) {
      p.streams[0].send({ ...data, project: 'another-project' });
      assert.equal(Reflect.get(p.document, 'title'), 'another-project · Context treemap');
    }
  }
});

// Every subagent is the session's: the picker lists each one under its session, a nested one under the agent that started it.
// Each names its task after its name, as Claude Code's agent switcher does.
test('the picker indents every subagent under its session', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  const labels = [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1].split(' · ')[0]);
  assert.ok(labels[0].endsWith(data.sessions[0].prompt));
  assert.deepEqual(labels.slice(1), [ '\u00a0\u00a0↳ lint-review — Review lint setup', '\u00a0\u00a0\u00a0\u00a0↳ general-purpose — Reply nested']);
});

// Sessions are named by date and first prompt, with their agents beneath them.
test('the picker lists sessions newest first in one list, with their subagents', () => {
  const base = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const newer = { ...earlier, id: 's-new', time: '2026-01-20T09:30:00.000Z' };
  const open = { ...earlier, id: 's-open', time: '2026-01-12T09:30:00.000Z', open: true };
  const data = { ...base, main: { ...base.main, time: '2026-01-15T09:00:00.000Z' }, sessions: [...base.sessions, earlier, open, newer] };
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  assert.doesNotMatch(html, /optgroup/);
  const labels = [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1].replace(/&amp;/g, '&'), m[2]]);
  assert.deepEqual(labels.map(([value]) => value), ['session=s-new', 'session=s-new&agent=b1', 'session=fixture-request', 'session=fixture-request&agent=a1', 'session=fixture-request&agent=a2', 'session=s-open', 'session=s-open&agent=b1', 'session=s-old', 'session=s-old&agent=b1']);
  assert.match(labels[7][1], /Jan.*10.* — Fix the login bug$/);
  assert.deepEqual(labels[8], ['session=s-old&agent=b1', '\u00a0\u00a0↳ helper — Help out']);
});

// Picking an option opens the view its value names: an earlier session, one of its agents, or main.
test('picking an earlier session or its agent opens that view', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' }, [earlier]);
  const p = loadPage(data, { live: true }), pick = (value: string) => { p.el('agent').onchange({ target: { value } }); return p.location.hash; };
  assert.equal(p.location.hash, '#session=fixture-request');
  assert.equal(pick('session=s-old'), '#session=s-old');
  assert.equal(pick('session=s-old&agent=b1'), '#session=s-old&agent=b1');
  assert.equal(pick('session=fixture-request&agent=a1'), '#session=fixture-request&agent=a1');
  assert.equal(pick('session=fixture-request'), '#session=fixture-request');
});

// A link into an earlier session's agent connects to that view and says, in the crumbs, which session it is.
test('a deep link into an earlier session\'s subagent opens it', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' }, [earlier]);
  const hash = '#' + new URLSearchParams({ session: 's-old', agent: 'b1', path: 'Messages' });
  const p = loadPage(data, { live: true, hash });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.streams.at(-1)!.url, '/events?session=s-old&agent=b1');
  p.streams.at(-1)!.send({ ...data, session: 's-old', agent: 'b1' });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.location.hash, hash);
});

// A link to a subagent's zoom level opens there once the agent's model arrives, whatever the session's tree holds.
test('a deep link into a subagent keeps its zoom path until the agent\'s model arrives', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const agentModel = { ...structuredClone(data), agent: 'a1', nodes: [...data.nodes,
    { name: 'Only in agent', value: 100, children: [{ name: 'Deeper', value: 100, children: [{ name: 'leaf', value: 100 }] }] }] };
  const hash = '#' + new URLSearchParams({ session: 'fixture-request', agent: 'a1', path: 'Only in agent>Deeper' });
  const p = loadPage(data, { live: true, hash });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.streams.at(-1)!.url, '/events?session=fixture-request&agent=a1');
  p.streams.at(-1)!.send(agentModel);
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.location.hash, hash);
});

// A browser opens 6 connections to a host: a page hidden for a while closes its stream, so other pages' requests go
// through, and pings the server so it keeps running. Shown again, it connects for the current model.
test('a hidden page closes its stream and pings, and connects again when shown', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const p = loadPage(data, { live: true, fetch: () => ({}) });
  const label: { textContent?: string } = {};
  p.el('live').querySelector = () => label;
  const visible = (shown: boolean) => { p.document.hidden = !shown; p.fire('document:visibilitychange'); };
  assert.equal(p.streams.length, 1);

  visible(false); visible(true); p.elapse();
  assert.notEqual(p.streams[0].closed, true, 'shown again within the wait: the stream stays');

  visible(false); p.elapse();
  assert.equal(p.streams[0].closed, true, 'hidden past the wait: the stream is closed');
  assert.equal(label.textContent, 'paused');
  assert.equal(p.fetched.filter((u) => u === '/ping').length, 1, 'it pings at once');
  p.elapse();
  assert.equal(p.fetched.filter((u) => u === '/ping').length, 2, 'and on');
  p.fire('hashchange'); // a hash change while hidden does not connect
  assert.equal(p.streams.length, 1);

  visible(true);
  assert.equal(p.streams.length, 2, 'shown: a new stream');
  p.streams[1].onopen();
  assert.equal(label.textContent, 'live');
  p.elapse();
  assert.equal(p.fetched.filter((u) => u === '/ping').length, 2, 'the pings stop');
  assert.deepEqual(p.errors.map(String), []);
});

// A stream that drops while the server hands over reconnects by itself. A run that replaces the server starts the new
// one before it listens, which can take a minute (`claude -p /context`): a page whose server doesn't answer keeps
// trying that long. When the server is still gone (it stopped while the page was frozen in the background, say), the
// page stops trying and says how to get a new one.
test('a page whose server stopped says so, and one whose server answers keeps reconnecting', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
  for (const [up, text] of [[false, 'stopped: run /context-treemap again'], [true, 'reconnecting']]) {
    const p = loadPage(data, { live: true, fetch: (url) => (url === '/alive' && up ? {} : null) });
    const label: { textContent?: string } = {};
    p.el('live').querySelector = () => label;
    p.streams[0].onopen();
    p.streams[0].onerror();
    await tick();
    p.fire('none'); await tick(); // the wait before it asks the server
    assert.equal(label.textContent, 'reconnecting', 'a server that may be starting: it keeps trying');
    assert.notEqual(p.streams[0].closed, true);
    p.elapse(); await tick(); // the longest a new server takes to start
    assert.equal(label.textContent, text, up ? 'the server answers' : 'the server is gone');
    assert.equal(p.streams[0].closed === true, !up, up ? 'it keeps reconnecting' : 'it stops trying');
    assert.deepEqual(p.errors.map(String), []);
  }
});

// The stream reconnects to the server that replaced the old one: no more asking, and the page is live again.
test('a page whose server is replaced is live again once the new one listens', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
  const p = loadPage(data, { live: true, fetch: () => null });
  const label: { textContent?: string } = {};
  p.el('live').querySelector = () => label;
  p.streams[0].onopen();
  p.streams[0].onerror();
  await tick(); p.fire('none'); await tick();
  p.streams[0].readyState = 1; p.streams[0].onopen(); // the new server listens
  p.elapse(); await tick();
  assert.equal(label.textContent, 'live');
  assert.notEqual(p.streams[0].closed, true);
  assert.deepEqual(p.errors.map(String), []);
});

// The live indicator, whose hover says whether the figures are exact and when the last reply came in, is live-only.
test('a static page says in its header whether the figures are exact, and as of when', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  assert.match(data.asOf, /^exact, last reply at /);
  const stat = (live: boolean) => String(loadPage(data, { live }).el('stat').innerHTML);
  assert.ok(stat(false).includes(data.asOf), stat(false));
  assert.ok(!stat(true).includes(data.asOf), 'the live page has it on the live indicator');
});

test('the picker preserves session order and the selected view when a session closes', () => {
  const open = { ...earlier, id: 's-open', time: '2026-01-12T09:30:00.000Z', open: true };
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' }, [earlier, open]);
  const p = loadPage(data, { live: true, hash: '#session=s-open' });
  const values = () => [...String(p.el('agent').innerHTML).matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);
  const before = values();
  assert.ok(before.indexOf('session=s-open') < before.indexOf('session=s-old'));
  const stream = p.streams.at(-1)!;
  stream.send({ ...data, session: 's-open' });
  stream.send({ ...data, session: 's-open', sessions: data.sessions.map(s => s.id === open.id ? { ...s, open: false } : s) });
  assert.deepEqual(values(), before);
  assert.equal(p.el('agent').value, 'session=s-open');
  assert.deepEqual(p.errors.map(String), []);
});

test('S opens the session picker and focuses it when native opening is unavailable', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const p = loadPage(data, { live: true }), picker = p.el('agent');
  let focused = 0, opened = 0;
  picker.focus = () => focused++;
  picker.showPicker = () => opened++;
  const key = (page: ReturnType<typeof loadPage>, k = 's', more: MockEvent = {}) => {
    let prevented = false;
    page.fire('keydown', { key: k, target: {}, preventDefault() { prevented = true; }, ...more });
    return prevented;
  };
  assert.equal(key(p, 's', { ctrlKey: true }), false);
  assert.equal(key(p, 's', { metaKey: true }), false);
  assert.equal(key(p, 's', { altKey: true }), false);
  assert.equal(key(p, 's', { target: { closest: () => ({}) } }), false);
  assert.equal(opened, 0);
  assert.ok(key(p));
  assert.deepEqual([focused, opened], [1, 1]);
  picker.showPicker = () => { throw new Error('Unsupported'); };
  assert.ok(key(p, 'S'));
  assert.equal(focused, 2);
  picker.hidden = true;
  assert.equal(key(p), false);
  assert.equal(key(loadPage(data, { live: false })), false);
  assert.deepEqual(p.errors.map(String), []);
});

test('a legacy hash gains the session ID and /clear follows the successor ID', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const p = loadPage(data, { live: true, hash: '#path=Messages' });
  const params = () => new URLSearchParams(p.location.hash.slice(1));
  assert.equal(params().get('session'), data.session);
  assert.equal(params().get('path'), 'Messages');
  assert.equal(p.streams[0].url, '/events?session=fixture-request');
  const next = { ...data.sessions[0], id: 'successor', prompt: 'Next prompt' };
  p.streams[0].send({ ...data, currentSession: next.id, session: next.id, sessions: [next, ...data.sessions] });
  assert.equal(params().get('session'), next.id);
  assert.equal(p.streams.at(-1)!.url, '/events?session=successor');
  assert.deepEqual(p.errors.map(String), []);
});
