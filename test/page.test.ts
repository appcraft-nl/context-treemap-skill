// Browser-side page behavior with the generated page running in a stand-in DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { page } from '../scripts/lib/page.ts';
import { run } from '../test-support/fixture-runner.ts';
import type { Data, TimelineRow, TreeNode } from '../scripts/lib/types.d.ts';
import { required } from '../test-support/assertions.ts';

// The page's scripts run as it loads: they draw, read the URL and connect. Run them on a stand-in browser, where every
// element, the canvas and the event stream accept whatever the page asks of them, so an error in that start (a script
// that reads another's state before it exists, say) fails here and not only in a browser. Not how the page looks.
// Each stand-in is callable and keeps what the page sets on it; read as a number or string it is 0.
// Only the properties the harness itself reads or writes are typed here. The VM's dynamic DOM accesses use the proxy.
interface MockTarget { closest?: (selector: string) => unknown }
interface MockEvent {
  target?: MockTarget;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  preventDefault?: () => void;
}
type Listener = (event: MockEvent) => void;
type Task = () => void;
interface StandIn extends MockTarget {
  (): StandIn;
  innerHTML: string;
  className: string;
  classList: {
    add(c: string): unknown;
    remove(c: string): unknown;
    contains(c: string): boolean;
    toggle?(c: string, on: boolean): unknown;
  };
  dataset: Record<string, string>;
  value: string;
  checked: boolean;
  hidden: boolean;
  tabIndex: number;
  textContent: string;
  activeElement: unknown;
  addEventListener(type: string, callback: Listener): unknown;
  getElementById(id: string): StandIn;
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): StandIn[];
  insertBefore(el: StandIn): unknown;
  getBoundingClientRect(): { top?: number; bottom?: number };
  focus(): unknown;
  showPicker(): unknown;
  onchange(event?: MockEvent & { target?: { value?: string } }): void;
  onclick(): void;
  oninput(): void;
  missing(): boolean;
}
interface MockStream {
  url: string;
  readyState: number;
  closed?: boolean;
  close(): void;
  send(model: Data): void;
  onmessage(event: { data: string }): void;
  onopen(): void;
  onerror(): void;
}
interface PageOptions {
  live: boolean;
  hash?: string;
  fetch?: (url: string) => unknown;
  storage?: Record<string, string>;
}

const standIn = (): StandIn => {
  const own = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === 'then' ? undefined
      : own.has(k) ? own.get(k) : (own.set(k, standIn()), own.get(k))),
    set: (_, k, v) => (own.set(k, v), true),
    apply: () => standIn(),
    construct: () => standIn(),
  }) as unknown as StandIn;
};
/**
 * Loads a page model's page at `hash`, live or static. Returns what its start and the callbacks it queued threw, its
 * location, the elements it asked for by id, its event streams, each with a send(model) that delivers a message, and
 * fire(type) for window events ('document:<type>' for the document's).
 */
// `fetch`: answers the page's requests (url -> JSON, or a promise of it; null: an error status); every IntersectionObserver is in
// `observers`. Timers of 10s or more (a fetch's time limit, the wait before a hidden page pauses) and intervals wait for
// elapse(), which runs each timer once and each interval again; the others run once the current step is done.
// `storage`: what localStorage holds, as an object (default: a stand-in that keeps nothing).
function loadPage(data: Data, { live, hash = '', fetch = () => Promise.reject(new Error('offline')), storage }: PageOptions) {
  const script = page(data, live ? 'test-build' : null).match(/<script>\n([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'page has no inline script');
  const queued: Task[] = [], late: ({ f: Task; every?: boolean } | null)[] = [], errors: unknown[] = [];
  const queue = (f: Task) => (queued.push(f), queued.length), run = (f: Task) => { try { f(); } catch (e) { errors.push(e); } };
  const listeners: Record<string, Listener[]> = {}, elements = new Map<string, StandIn>(), streams: MockStream[] = [], observers: unknown[] = [], fetched: string[] = [];
  const location = { hash, reload() {}, replace(h: string) { this.hash = h; } };
  const cancel = (id: number) => { if (id < 0) late[-id - 1] = null; }; // a long timer or an interval
  const document = standIn();
  document.addEventListener = (type, f) => (listeners['document:' + type] ??= []).push(f);
  document.getElementById = (id) => elements.get(id) ?? (elements.set(id, standIn()), elements.get(id)!);
  for (const id of ['tdlg', 'side', 'dview']) document.getElementById(id).addEventListener = (type, f) => (listeners[id + ':' + type] ??= []).push(f);
  document.getElementById('tfind').value = ''; // a text box starts empty
  function EventSource(url: string) {
    const s = standIn() as unknown as MockStream;
    s.url = url; s.readyState = 0; // CONNECTING
    s.close = () => { s.closed = true; };
    s.send = (model: Data) => { run(() => s.onmessage({ data: JSON.stringify({ ...model, details: undefined }) })); for (const f of queued.splice(0)) run(f); };
    streams.push(s);
    return s;
  }
  Object.assign(EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  function IntersectionObserver(callback: (...args: unknown[]) => void) { const o = { callback, observed: [] as StandIn[], observe: (el: StandIn) => o.observed.push(el), unobserve: (el: StandIn) => o.observed.splice(o.observed.indexOf(el), 1), disconnect() {} }; observers.push(o); return o; }
  const fetchJson = (url: string, { signal }: { signal?: AbortSignal } = {}) => {
    fetched.push(url);
    const aborted = new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    return Promise.race([Promise.resolve(fetch(url)), aborted])
      .then((body) => ({ ok: body != null, status: body != null ? 200 : 404, json: async () => body, text: async () => JSON.stringify(body) }));
  };
  const localStorage = storage ? { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: unknown) => { storage[k] = String(v); }, removeItem: (k: string) => { delete storage[k]; } } : standIn();
  const g: Record<string, unknown> = { document, localStorage, navigator: standIn(), EventSource, IntersectionObserver, fetch: fetchJson,
    location, history: { replaceState: (_state: unknown, _unused: string, hash: string) => location.replace(hash) }, devicePixelRatio: 1,
    addEventListener: (type: string, f: Listener) => (listeners[type] ??= []).push(f), URLSearchParams, structuredClone, Event: standIn(),
    setTimeout: (f: Task, ms: number) => (ms >= 10e3 ? -late.push({ f }) : queue(f)), clearTimeout: cancel, setInterval: (f: Task) => -late.push({ f, every: true }), clearInterval: cancel, AbortController, requestAnimationFrame: queue, cancelAnimationFrame() {}, console };
  g.window = g;
  run(() => runInNewContext(script, g, { filename: 'page.js' }));
  for (const f of queued.splice(0)) run(f);
  // fire(type, event): the page's window listeners for an event, such as hashchange.
  const fire = (type: string, event: MockEvent = {}) => { for (const f of listeners[type] ?? []) run(() => f(event)); for (const f of queued.splice(0)) run(f); };
  const elapse = () => {
    late.forEach((t, i) => { if (!t) return; if (!t.every) late[i] = null; run(t.f); });
    for (const f of queued.splice(0)) run(f);
  };
  return { errors, location, document, el: (id: string) => required(elements.get(id), `Missing element ${id}`), streams, observers, fetched, fire, elapse };
}

test('the page starts without errors: static, live, and live on a nested subagent', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.ok(data.agents.some((a) => a.depth > 1), 'the fixture has a nested agent');
  for (const [live, hash] of [[false, ''], [true, ''], [true, '#agent=a2'], [true, '#path=Messages']] as const)
    assert.deepEqual(loadPage(data, { live, hash }).errors.map(String), [], (live ? 'live' : 'static') + ' page at "' + hash + '"');
});

// Every subagent is the session's: the picker lists each one under main, a nested one under the agent that started it.
// Each names its task after its name, as Claude Code's agent switcher does.
test('the picker indents every subagent under main', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  const labels = [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1].split(' · ')[0]);
  assert.deepEqual(labels, ['main', '\u00a0\u00a0↳ lint-review — Review lint setup', '\u00a0\u00a0\u00a0\u00a0↳ general-purpose — Reply nested']);
});

// Sessions are named by date and first prompt, with their agents beneath them.
const earlier = { id: 's-old', time: '2026-01-10T09:30:00.000Z', prompt: 'Fix the login bug', size: 120000,
  agents: [{ id: 'b1', name: 'helper', description: 'Help out', finished: true, parent: null, depth: 1 }] };
test('the picker lists sessions newest first in one list, with their subagents', () => {
  const base = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const newer = { ...earlier, id: 's-new', time: '2026-01-20T09:30:00.000Z' };
  const open = { ...earlier, id: 's-open', time: '2026-01-12T09:30:00.000Z', open: true };
  const data = { ...base, main: { ...base.main, time: '2026-01-15T09:00:00.000Z' }, sessions: [earlier, open, newer] };
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  assert.doesNotMatch(html, /optgroup/);
  const labels = [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1].replace(/&amp;/g, '&'), m[2]]);
  assert.deepEqual(labels.map(([value]) => value), ['session=s-new', 'session=s-new&agent=b1', '', 'agent=a1', 'agent=a2', 'session=s-open', 'session=s-open&agent=b1', 'session=s-old', 'session=s-old&agent=b1']);
  assert.match(labels[7][1], /Jan.*10.* — Fix the login bug$/);
  assert.deepEqual(labels[8], ['session=s-old&agent=b1', '\u00a0\u00a0↳ helper — Help out']);
});

// Picking an option opens the view its value names: an earlier session, one of its agents, or main.
test('picking an earlier session or its agent opens that view', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const p = loadPage(data, { live: true }), pick = (value: string) => { p.el('agent').onchange({ target: { value } }); return p.location.hash; };
  assert.equal(pick('session=s-old'), '#session=s-old');
  assert.equal(pick('session=s-old&agent=b1'), '#session=s-old&agent=b1');
  assert.equal(pick('agent=a1'), '#agent=a1');
  assert.equal(pick(''), '#');
});

// A link into an earlier session's agent connects to that view and says, in the crumbs, which session it is.
test('a deep link into an earlier session\'s subagent opens it', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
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
  const hash = '#' + new URLSearchParams({ agent: 'a1', path: 'Only in agent>Deeper' });
  const p = loadPage(data, { live: true, hash });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.streams.at(-1)!.url, '/events?agent=a1');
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

test('the content dialog orders entries by size and navigates them in that order', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const model = { ...data, nodes: [...data.nodes, { name: 'Test content', value: 60, content: 'test' }] };
  const rows = [{ i: 0, summary: 'Small', tokens: 10 }, { i: 1, summary: 'Large', tokens: 30 }, { i: 2, summary: 'Medium', tokens: 20 }];
  const p = loadPage(model, { live: true, fetch: (url) => new URL(url, 'http://x').searchParams.has('item')
    ? { sections: [{ label: 'Input', tokens: 1, input: { command: 'ls' } }] } : rows });
  p.fire('side:click', { target: { closest: (selector) => selector === '[data-cat]' ? { dataset: { cat: 'Test content' } } : null } });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.deepEqual([...String(p.el('dlist').innerHTML).matchAll(/data-item="(\d+)"/g)].map((m) => Number(m[1])), [1, 2, 0]);
  assert.match(String(p.el('dview').innerHTML), /Item 2 ·/);
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle();
  assert.match(String(p.el('dview').innerHTML), /Item 3 ·/);
  assert.doesNotMatch(page(model, 'test-build'), /id="dsort"/);
});

test('the content dialog restores its tile and selected entry from the hash', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = 'bucket:Test & content';
  const model = { ...data, nodes: [...data.nodes, { name: 'Test content', value: 60, content: key }] };
  const rows = [{ i: 0, summary: 'Small', tokens: 10 }, { i: 1, summary: 'Large', tokens: 30 }, { i: 2, summary: 'Medium', tokens: 20 }];
  const fetch = (url: string) => new URL(url, 'http://x').searchParams.has('item') ? { sections: [] } : rows;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const p = loadPage(model, { live: true, fetch });
  p.fire('side:click', { target: { closest: (selector) => selector === '[data-cat]' ? { dataset: { cat: 'Test content' } } : null } });
  await settle();
  const params = () => new URLSearchParams(p.location.hash.slice(1));
  assert.equal(params().get('content'), key);
  assert.equal(params().get('item'), '1');
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle();
  assert.equal(params().get('item'), '2');
  const hash = p.location.hash;
  const restored = loadPage(model, { live: true, hash, fetch });
  await settle();
  assert.equal(restored.el('dlg').hidden, false);
  assert.equal(restored.el('dtitle').textContent, 'Test content');
  assert.match(restored.el('dview').innerHTML, /Item 3 ·/);
  restored.streams[0].send({ ...model, header: ['Update'] }); await settle();
  assert.equal(restored.location.hash, hash);
  restored.el('dclose').onclick();
  assert.equal(restored.el('dlg').hidden, true);
  assert.equal(new URLSearchParams(restored.location.hash.slice(1)).has('content'), false);
  assert.equal(new URLSearchParams(restored.location.hash.slice(1)).has('item'), false);
  restored.location.hash = hash; restored.fire('hashchange'); await settle();
  assert.equal(restored.el('dlg').hidden, false);
  assert.match(restored.el('dview').innerHTML, /Item 3 ·/);
  restored.location.hash = hash.replace('item=2', 'item=0'); restored.fire('hashchange'); await settle();
  assert.match(restored.el('dview').innerHTML, /Item 1 ·/);
  restored.location.hash = hash.replace('item=2', 'item=999'); restored.fire('hashchange'); await settle();
  assert.match(restored.el('dview').innerHTML, /Item 2 ·/, 'a missing item falls back to the largest');
  assert.equal(new URLSearchParams(restored.location.hash.slice(1)).get('item'), '1');
  assert.deepEqual(restored.errors.map(String), []);
});

test('a content dialog deep link waits for the selected agent model', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const model = { ...data, agent: 'a1', nodes: [...data.nodes, { name: 'Agent content', value: 10, content: 'agent-items' }] };
  const hash = '#agent=a1&content=agent-items&item=0';
  const p = loadPage(data, { live: true, hash, fetch: (url) => new URL(url, 'http://x').searchParams.has('item')
    ? { sections: [] } : [{ i: 0, summary: 'Only', tokens: 10 }] });
  assert.equal(p.fetched.some((url) => url.startsWith('/content?')), false);
  p.streams.at(-1)!.send(model);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(p.location.hash, hash);
  assert.equal(p.el('dlg').hidden, false);
  assert.match(p.el('dview').innerHTML, /Item 1 ·/);
  assert.ok(p.fetched.some((url) => url.startsWith('/content?') && url.includes('agent=a1')));
  assert.deepEqual(p.errors.map(String), []);
});

test('both dialogs show JSONL line numbers and preserve the exact selection in either direction', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const model = { ...data, nodes: [...data.nodes, { name: 'Test content', value: 60, content: 'test' }] };
  const contentRows = [
    { i: 0, summary: 'Small', tokens: 10, entry: 0, line: 5 },
    { i: 1, summary: 'Large', tokens: 50, entry: 1, line: 12, links: [{ entry: 1, line: 12 }, { entry: 2, line: 18 }] },
    { i: 2, summary: 'Other block', tokens: 10, entry: 3, line: 18 },
  ];
  const rows = [
    { i: 0, at: 4, line: 5, kind: 'prompt', summary: 'Small', tokens: 10, key: 'test' },
    { i: 1, at: 11, line: 12, kind: 'call', summary: 'Call', tokens: 20, key: 'test' },
    { i: 2, at: 17, line: 18, kind: 'result', summary: 'Large result', tokens: 30, key: 'test', answers: 1 },
    { i: 3, at: 17, line: 18, kind: 'reply', summary: 'Different block on same line', tokens: 10, key: 'test' },
  ];
  const fetch = (url: string) => {
    const request = new URL(url, 'http://x'), q = request.searchParams;
    if (request.pathname === '/content') return q.has('item') ? { sections: [] } : contentRows;
    if (q.has('entry')) return { sections: [{ label: 'Text', tokens: 10, text: 'Selected message ' + q.get('entry') }] };
    return { file: 'fixture-exact', version: 1, total: rows.length, rows };
  };
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const p = loadPage(model, { live: true, hash: '#content=test', fetch });
  await settle();
  assert.equal(p.el('dtranscript').hidden, false);
  assert.match(p.el('dlist').innerHTML, /#12.*#18/);
  assert.match(p.el('dview').innerHTML, /#12/);
  p.el('dtranscript').onclick(); p.fire('hashchange'); await settle();
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('entry'), '1');
  assert.match(p.el('tview').innerHTML, /#12/);
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle();
  assert.match(p.el('tview').innerHTML, /#18/);
  assert.match(p.el('tview').innerHTML, /answers #12/);
  p.fire('tdlg:click', { target: { closest: (selector) => selector === '[data-key]' ? { dataset: { key: 'test', entry: '2' } } : null } });
  p.fire('hashchange'); await settle();
  assert.equal(p.el('dlg').hidden, false);
  assert.match(p.el('dview').innerHTML, /#18/);
  p.fire('keydown', { key: 't', target: {}, preventDefault() {} }); p.fire('hashchange'); await settle();
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('entry'), '2');
  assert.equal(p.el('dlg').hidden, true);
  assert.equal(p.el('tdlg').hidden, false);
  assert.match(p.el('tview').innerHTML, /Selected message 2/);
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle();
  p.fire('tdlg:click', { target: { closest: (selector) => selector === '[data-key]' ? { dataset: { key: 'test', entry: '3' } } : null } });
  p.fire('hashchange'); await settle();
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('item'), '2', 'different blocks on one line stay distinct');
  assert.match(p.el('dview').innerHTML, /#18/);
  assert.deepEqual(p.errors.map(String), []);
});

// An item whose fetch hangs gives up after a while; selecting it again, or Retry, fetches it again.
test('a content item that did not load is fetched again when selected again', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const model = { ...data, nodes: [...data.nodes, { name: 'Test content', value: 60, content: 'test' }] };
  const rows = [{ i: 0, summary: 'Only', tokens: 10 }], pending: ((value: unknown) => void)[] = [];
  const p = loadPage(model, { live: true, fetch: (url) => new URL(url, 'http://x').searchParams.has('item')
    ? new Promise((resolve) => pending.push(resolve)) : rows });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const view = () => String(p.el('dview').innerHTML), itemFetches = () => p.fetched.filter((u) => u.includes('item=')).length;
  p.fire('side:click', { target: { closest: (selector) => selector === '[data-cat]' ? { dataset: { cat: 'Test content' } } : null } });
  await settle();
  assert.equal(itemFetches(), 1);
  p.elapse(); await settle();
  assert.match(view(), /Could not load this item/);
  p.fire('dview:click', { target: { closest: (selector) => (selector === '[data-retry]' ? {} : null) } }); await settle();
  assert.equal(itemFetches(), 2, 'Retry fetches it again');
  required(pending.at(-1))(null); await settle(); // an error status
  assert.match(view(), /Could not load this item/);
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle(); // the only item, selected again
  assert.equal(itemFetches(), 3, 'selected again: fetched again');
  required(pending.at(-1))({ sections: [{ label: 'Input', tokens: 1, input: { command: 'ls' } }] });
  await settle();
  assert.match(view(), /Item 1 ·/);
  assert.deepEqual(p.errors.map(String), []);
});

// A transcript row's summary, as the list draws it.
const summary = (el: StandIn) => required(/<span class="t">([^<]*)/.exec(el.innerHTML))[1];

// The transcript dialog: opened by the hash, rows in order from /transcript, the last selected (the session still runs)
// and only its text fetched, and new rows appended when the live page gets a new model; the selection follows them
// while it is on the last row.
test('the transcript dialog loads rows in order, the selected one\'s text, and appends new ones', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = data.nodes.flatMap(function all(n: TreeNode): TreeNode[] { return [n, ...(n.children ?? []).flatMap(all)]; }).find((n) => n.content)?.content;
  const rows: TimelineRow[] = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10, key }, { i: 1, at: 1, kind: 'reply', summary: 'Second', tokens: 20 }];
  let total = 2;
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'full text ' + q.get('entry') }] };
    const from = Number(q.get('from'));
    return { file: 'fixture-exact', version: 1, total, rows: rows.slice(from, total) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted: StandIn[] = [];
  const list = p.el('tlist');
  list.focus = () => { p.document.activeElement = list; };
  list.insertBefore = (el) => {
    const classes = new Set(el.className.split(' '));
    el.classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) };
    el.focus = () => { p.document.activeElement = el; };
    inserted.push(el);
  };
  list.querySelector = (selector) => inserted.find((el) => selector === '.item.sel' ? el.classList.contains('sel') : selector === '.item[data-i="' + el.dataset.i + '"]') ?? null;
  const settle = () => new Promise<void>((r) => setImmediate(r));
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.el('tdlg').hidden, false, 'opened by the hash');
  assert.deepEqual(inserted.map(summary), ['First', 'Second']);
  assert.match(inserted[0].innerHTML, /class="chip"/, 'a counted row has its tile\'s chip');
  assert.doesNotMatch(inserted[1].innerHTML, /class="chip"/);
  assert.deepEqual(p.fetched.filter((u) => u.includes('entry=')), ['/transcript?entry=1'], 'only the selected row\'s text: the last');
  assert.match(String(p.el('tview').innerHTML), /full text 1/);
  const press = async (k: string) => { p.fire('keydown', { key: k, target: {}, preventDefault() {} }); await settle(); };
  await press('ArrowUp');
  assert.match(String(p.el('tview').innerHTML), /full text 0/, 'the arrow keys move the selection');
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('entry'), '0');
  p.document.activeElement = p.el('tfirst');
  p.el('tfirst').onclick(); await settle();
  assert.equal(p.document.activeElement, inserted[0], 'First moves focus to the first entry');
  assert.equal(inserted[0].tabIndex, 0);
  await press('ArrowDown');
  assert.equal(p.document.activeElement, inserted[1], 'keyboard focus follows the selection');
  assert.equal(inserted[0].tabIndex, -1);
  assert.equal(inserted[1].tabIndex, 0);
  p.document.activeElement = p.el('tfirst');
  p.fire('tdlg:click', { target: { closest: (selector) => selector === '#tlist .item' ? inserted[0] : null } });
  await settle();
  assert.equal(p.document.activeElement, inserted[0], 'clicking an entry focuses it');
  await press('ArrowDown');

  rows.push({ i: 2, at: 2, kind: 'call', summary: 'Third', tokens: 5, tool: 'Read' }); total = 3;
  p.streams.at(-1)!.send({ ...data, usage: 'changed' });
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.deepEqual(inserted.map(summary), ['First', 'Second', 'Third']);
  assert.match(String(p.el('tview').innerHTML), /full text 2/, 'on the last row, the selection follows a new one');
  assert.match(p.location.hash, /transcript=1/, 'a live update keeps the dialog in the hash');

  await press('ArrowUp');
  rows.push({ i: 3, at: 3, kind: 'reply', summary: 'Fourth', tokens: 5 }); total = 4;
  p.streams.at(-1)!.send({ ...data, usage: 'changed again' });
  await settle();
  assert.equal(inserted.length, 4);
  assert.match(String(p.el('tview').innerHTML), /full text 1/, 'elsewhere, it stays');
});

// Every view opens at its last row, even when its rows take more than one page. The edge buttons move between them.
// A request can hang (behind other pages' streams, say): it gives up after a while, and the row can be loaded again by
// selecting it or with Retry. Selected again while its text is on the way, a row waits for that request.
test('a transcript entry that did not load is fetched again when selected again', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10 }, { i: 1, at: 1, kind: 'reply', summary: 'Second', tokens: 20 }];
  const pending: { entry: string | null; resolve: (value: unknown) => void }[] = []; // entry fetches the test answers itself, as { entry, resolve }
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    if (!q.has('entry')) return { file: 'fixture-exact', version: 1, total: 2, rows };
    return new Promise((resolve) => pending.push({ entry: q.get('entry'), resolve }));
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted: StandIn[] = [], list = p.el('tlist');
  list.insertBefore = (el) => { el.classList = { add() {}, remove() {}, contains: () => false }; el.focus = () => {}; inserted.push(el); };
  list.querySelector = () => null;
  const settle = () => new Promise<void>((r) => setImmediate(r));
  const entryFetches = () => p.fetched.filter((u) => u.includes('entry='));
  const click = async (target: (selector: string) => unknown) => { p.fire('tdlg:click', { target: { closest: (sel) => target(sel) } }); await settle(); };
  const selectRow = (i: number) => click((sel) => (sel === '#tlist .item' ? inserted[i] : null));
  const pane = () => String(p.el('tview').innerHTML);
  await settle();
  assert.deepEqual(entryFetches(), ['/transcript?entry=1'], 'the last row is selected');
  assert.match(pane(), /Loading…/);

  p.elapse(); await settle(); // it hangs past the time limit
  assert.match(pane(), /Could not load this entry/);
  assert.match(pane(), /data-retry/);
  await selectRow(1);
  assert.equal(entryFetches().length, 2, 'selected again: fetched again');
  await selectRow(0); await selectRow(1);
  assert.equal(entryFetches().length, 3, 'only the other row: row 1 is still on the way');
  required(pending.find((x) => x.entry === '1' && pending.indexOf(x) > 0)).resolve({ sections: [{ label: 'Text', tokens: 1, text: 'full text 1' }] });
  await settle();
  assert.match(pane(), /full text 1/);

  await selectRow(0);
  required(pending.find((x) => x.entry === '0')).resolve(null); // an error status
  await settle();
  assert.match(pane(), /Could not load this entry/);
  await click((sel) => (sel === '[data-retry]' ? {} : null));
  assert.equal(entryFetches().filter((u) => u.endsWith('=0')).length, 2, 'Retry fetches it again');
  required(pending.at(-1)).resolve({ sections: [{ label: 'Text', tokens: 1, text: 'full text 0' }] });
  await settle();
  assert.match(pane(), /full text 0/);
  assert.deepEqual(p.errors.map(String), []);
});

test('the transcript dialog opens every view at its last row and jumps to either end', async () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const rows = Array.from({ length: 450 }, (_, i) => ({ i, at: i, kind: 'reply', summary: 'Row ' + i, tokens: 1 }));
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('q')) return { file: 'x', version: 1, total: rows.length, hits: [12, 230] };
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of row ' + q.get('entry') }] };
    const from = Number(q.get('from')), limit = Number(q.get('limit'));
    return { file: 'x', version: 1, total: rows.length, rows: rows.slice(from, from + limit) };
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r)); };
  const opened = async (hash: string, agents?: Record<string, boolean>) => {
    const p = loadPage(agents ? { ...data, agents: data.agents.map((a) => ({ ...a, finished: agents[a.id] ?? a.finished })) } : data, { live: true, hash, fetch: answer });
    p.el('tlist').insertBefore = () => {};
    // The last entry is beyond the loaded page and its marker is off screen.
    p.el('tmore').getBoundingClientRect = () => ({ top: 10000 });
    p.el('tlist').getBoundingClientRect = () => ({ bottom: 100 });
    await settle();
    assert.deepEqual(p.errors.map(String), []);
    const selected = () => /text of row (\d+)/.exec(String(p.el('tview').innerHTML))?.[1];
    assert.equal(selected(), '449', hash);
    p.el('tfirst').onclick(); await settle();
    assert.equal(selected(), '0', 'First selects the first entry');
    p.el('tlast').onclick(); await settle();
    assert.equal(selected(), '449', 'Last selects the last entry');
    const press = async (key: string, target: MockTarget = {}) => { p.fire('keydown', { key, target, preventDefault() {} }); await settle(); };
    await press('Home'); assert.equal(selected(), '0', 'Home: the first entry');
    await press('End'); assert.equal(selected(), '449', 'End: the last entry');
    await press('g'); assert.equal(selected(), '0', 'g: the first entry');
    await press('G'); assert.equal(selected(), '449', 'G: the last entry');
    await press('Home', { closest: (sel) => (sel.includes('input') ? {} : null) });
    assert.equal(selected(), '449', 'Home in the search box moves its caret, not the selection');
    p.el('tfirst').onclick(); await settle();
    p.location.hash = hash.replace(/&?transcript=1/, ''); p.fire('hashchange');
    p.location.hash = hash; p.fire('hashchange'); await settle();
    assert.equal(selected(), '449', 'reopening goes to the last entry');
  };
  await opened('#transcript=1');
  await opened('#session=s-old&transcript=1');
  await opened('#agent=a1&transcript=1', { a1: true });
  await opened('#agent=a1&transcript=1', { a1: false });
  const restored = loadPage(data, { live: true, hash: '#transcript=1&entry=230&q=Row+%26', fetch: answer });
  restored.el('tmore').getBoundingClientRect = () => ({ top: 10000 });
  restored.el('tlist').getBoundingClientRect = () => ({ bottom: 100 });
  await settle();
  assert.equal(restored.el('tfind').value, 'Row &');
  assert.ok(restored.fetched.includes('/transcript?q=Row%20%26'));
  assert.match(String(restored.el('tview').innerHTML), /text of row 230/);
  assert.deepEqual(restored.errors.map(String), []);
});

// The dialog's search: the server finds the rows, the list hides the others and marks the matches in what it shows, the
// first row found is selected, its button shows it among the rows around it, and Escape in the box lists every row
// again; both keep the row selected.
test('the transcript dialog searches its rows and marks the matches', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10 }, { i: 1, at: 1, kind: 'reply', summary: 'Second <b>', tokens: 20 }];
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('q')) return { file: 'fixture-exact', version: 1, total: 2, hits: q.get('q') === 'ond <' ? [1] : [] };
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of ' + rows[Number(q.get('entry'))].summary }] };
    return { file: 'fixture-exact', version: 1, total: 2, rows };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted: StandIn[] = [];
  p.el('tlist').insertBefore = (el) => {
    const cls = new Set(String(el.className).split(' '));
    el.classList = { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
    el.missing = () => cls.has('miss');
    inserted.push(el);
  };
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = () => new Promise<void>((r) => setImmediate(r));
  await settle();
  const find = p.el('tfind'), type = async (text: string) => { find.value = text; find.oninput(); p.fire('flush'); await settle(); await settle(); };
  assert.equal(p.el('tctx').hidden, true, 'no search: no button');

  await type('ond <');
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('q'), 'ond <');
  assert.ok(p.fetched.includes('/transcript?q=ond%20%3C'), 'the server searches');
  assert.deepEqual(inserted.map((el) => el.missing()), [true, false], 'only the row found is listed');
  assert.match(inserted[1].innerHTML, /<span class="t">Sec<mark>ond &lt;<\/mark>b&gt;<\/span>/, 'its match marked in the list, escaped');
  assert.match(String(p.el('tview').innerHTML), /text of Sec<mark>ond &lt;<\/mark>b&gt;/, 'selected, its match marked in the pane');
  assert.equal(p.el('tnote').textContent, '1 of 2 rows');
  p.fire('keydown', { key: 'Enter', target: find, preventDefault() {} });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.el('tctx').hidden, false, 'a row found selected: its button');

  p.el('tctx').onclick();
  await settle();
  assert.equal(find.value, '', 'the search cleared');
  assert.equal(new URLSearchParams(p.location.hash.slice(1)).get('q'), null);
  assert.deepEqual(inserted.map((el) => el.missing()), [false, false], 'every row listed');
  assert.doesNotMatch(inserted[1].innerHTML, /<mark>/);
  assert.match(String(p.el('tview').innerHTML), /text of Second &lt;b&gt;/, 'the row found still selected, unmarked');
  assert.equal(p.el('tctx').hidden, true);
  assert.equal(p.el('tnote').textContent, '2 rows');

  await type('ond <');

  p.fire('keydown', { key: 'Escape', target: find, preventDefault() {} });
  await settle();
  assert.equal(p.el('tdlg').hidden, false, 'Escape in a box with text clears it, not the dialog');
  assert.deepEqual(inserted.map((el) => el.missing()), [false, false]);
  assert.doesNotMatch(inserted[1].innerHTML, /<mark>/);
  assert.equal(p.el('tnote').textContent, '2 rows');

  await type('ond <');
  p.el('tfirst').onclick(); await settle();
  assert.equal(find.value, '', 'First clears the search to reach the original first entry');
  assert.match(String(p.el('tview').innerHTML), /text of First/);
  await type('First');
  p.el('tlast').onclick(); await settle();
  assert.equal(find.value, '', 'Last clears the search to reach the latest entry');
  assert.match(String(p.el('tview').innerHTML), /text of Second/);
});

// The dialog keeps up with its transcript: it starts over for another one (after /clear), fetches the rows it shows
// again when the server rebuilt them, and catches up when opened again.
test('the transcript dialog starts over after /clear, refreshes rebuilt rows, and catches up when reopened', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const row = (i: number, summary: string, extra?: Partial<TimelineRow>): TimelineRow => ({ i, at: i, kind: 'prompt', summary, tokens: 1, ...extra });
  let state = { file: 'a', version: 1, rows: [row(0, 'A0'), row(1, 'A1')] };
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams, from = Number(q.get('from')), limit = Number(q.get('limit'));
    if (q.has('entry')) return { summary: 'row', sections: [] };
    return { file: state.file, version: state.version, total: state.rows.length, rows: state.rows.slice(from, from + limit) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted: StandIn[] = [];
  p.el('tlist').insertBefore = (el) => inserted.push(el);
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); };
  const summaries = () => inserted.map(summary);
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1']);
  p.fire('keydown', { key: 'ArrowUp', target: {}, preventDefault() {} }); // the first row selected
  await settle();

  // Rebuilt: the same rows, now the first with a link to the agent it started, and one more.
  state = { file: 'a', version: 2, rows: [row(0, 'A0', { kind: 'call', agent: 'a1' }), row(1, 'A1'), row(2, 'A2')] };
  p.streams.at(-1)!.send({ ...data, usage: '1' });
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1', 'A2']);
  assert.match(inserted[0].innerHTML, /class="kind">call</, 'the rebuilt row is drawn again');
  assert.match(String(p.el('tview').innerHTML), /data-agent="a1"/, 'and so is the selected one, in the pane');

  // Closed, and the session gains a row meanwhile: opening it again catches up.
  p.location.hash = '#'; p.fire('hashchange');
  state.rows.push(row(3, 'A3'));
  p.location.hash = '#transcript=1'; p.fire('hashchange');
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1', 'A2', 'A3']);

  // /clear: another transcript, with fewer rows.
  state = { file: 'b', version: 3, rows: [row(0, 'B0')] };
  inserted.length = 0;
  p.streams.at(-1)!.send({ ...data, usage: '2' });
  await settle();
  assert.deepEqual(summaries(), ['B0']);
  assert.deepEqual(p.errors.map(String), []);
});

// A live update draws again only what changed: the rows when their chips' tiles did, the rows from the first the server
// changed (it says which, since the version the page has), and the pane when its row changed.
test('the transcript dialog draws again only what changed', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = data.nodes.flatMap(function all(n: TreeNode): TreeNode[] { return [n, ...(n.children ?? []).flatMap(all)]; }).find((n) => n.content)?.content;
  const row = (i: number, extra?: Partial<TimelineRow>): TimelineRow => ({ i, at: i, kind: 'prompt', summary: 'R' + i, tokens: 10, key, ...extra });
  let state = { version: 1, changed: 3, rows: [row(0), row(1), row(2)] };
  const answer = (url: string) => {
    const q = new URL(url, 'http://x').searchParams, from = Number(q.get('from')), limit = Number(q.get('limit'));
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'full text ' + q.get('entry') }] };
    return { file: 'a', version: state.version, total: state.rows.length, rows: state.rows.slice(from, from + limit), ...(q.has('since') && { changed: state.changed }) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted: StandIn[] = [];
  p.el('tlist').insertBefore = (el) => inserted.push(el);
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); };
  await settle();
  p.fire('keydown', { key: 'Home', target: {}, preventDefault() {} }); // the first row selected
  await settle();
  assert.match(String(p.el('tview').innerHTML), /full text 0/);
  // What is drawn again loses its mark.
  const mark = () => { for (const el of [...inserted, p.el('tview')]) el.innerHTML = 'MARK'; };
  const drawn = () => [...inserted.map((el, i) => el.innerHTML !== 'MARK' && 'row ' + i), p.el('tview').innerHTML !== 'MARK' && 'pane'].filter(Boolean);
  const update = async (usage: string) => { mark(); p.fetched.length = 0; p.streams.at(-1)!.send({ ...data, usage }); await settle(); };

  await update('1');
  assert.deepEqual(drawn(), [], 'the same tiles: nothing');

  state = { version: 2, changed: 2, rows: [row(0), row(1), row(2, { tokens: 5 })] };
  await update('2');
  assert.deepEqual(drawn(), ['row 2'], 'the row the server changed');
  assert.ok(p.fetched.some((u) => /since=1/.test(u)), 'it says which version it has');
  assert.deepEqual(p.fetched.filter((u) => /limit=500/.test(u)).map((u) => new URL(u, 'http://x').searchParams.get('from')), ['2'], 'fetched from there');

  state = { version: 3, changed: 0, rows: [row(0, { kind: 'call', agent: 'a1' }), row(1), row(2, { tokens: 5 })] };
  await update('3');
  assert.deepEqual(drawn(), ['row 0', 'row 1', 'row 2', 'pane'], 'from the first changed on; the selected row changed: the pane too');
  assert.match(String(p.el('tview').innerHTML), /data-agent="a1"/);

  // A changed row that is the new largest, or the largest that shrank: every bar is scaled to the largest now.
  const widths = () => inserted.map((el) => Number(/width:([\d.]+)%/.exec(el.innerHTML)?.[1]));
  state = { version: 4, changed: 2, rows: [row(0, { kind: 'call', agent: 'a1' }), row(1), row(2, { tokens: 50 })] };
  await update('4');
  assert.deepEqual(drawn(), ['row 0', 'row 1', 'row 2'], 'a new largest: every row');
  assert.deepEqual(widths(), [20, 20, 100]);
  state = { version: 5, changed: 2, rows: [row(0, { kind: 'call', agent: 'a1' }), row(1), row(2, { tokens: 5 })] };
  await update('5');
  assert.deepEqual(widths(), [100, 100, 50], 'the largest shrank');
  assert.deepEqual(p.errors.map(String), []);
});

test('script results preserve the execution header and open JSON output', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const header = 'Script completed\nWall time 0.4 seconds\nOutput:';
  const text = header + '\n\n' + JSON.stringify({ output: '## Workflow\n- Keep it short.' });
  const sections = [text, header + '\n[1,2]', header + '\n{"unfinished":', 'Some text\n{"output": 1}']
    .map((text) => ({ label: 'Result', tokens: 10, text }));
  const p = loadPage(data, { live: true, hash: '#transcript=1', storage: {}, fetch: (url) => new URL(url, 'http://x').searchParams.has('entry')
    ? { sections } : { file: 'a', version: 1, total: 1, rows: [{ i: 0, at: 0, kind: 'result', summary: 'Result', tokens: 40 }] } });
  await new Promise<void>((r) => setImmediate(r));
  const pane = () => String(p.el('tview').innerHTML);
  assert.match(pane(), /Script completed\nWall time 0\.4 seconds\nOutput:<\/pre><div class="kv jt"><code>output<\/code><pre data-hl="auto">## Workflow\n- Keep it short\.<\/pre>/);
  assert.match(pane(), /<pre data-hl="json">\[\s*1,\s*2\s*\]<\/pre>/);
  assert.match(pane(), /Output:\n\{&quot;unfinished&quot;:<\/pre>/);
  assert.match(pane(), /Some text\n\{&quot;output&quot;: 1\}<\/pre>/);
  p.el('tjson').checked = true; p.el('tjson').onchange();
  assert.match(pane(), /Output:\n\n\{&quot;output&quot;:&quot;## Workflow\\n- Keep it short\.&quot;\}<\/pre>/);
  assert.doesNotMatch(pane(), /class="kv jt"/);
  assert.deepEqual(p.errors.map(String), []);
});

test('concatenated JSON results have separate formatted blocks', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const first = JSON.stringify({ nested: { value: '}{ inside a string' } });
  const second = JSON.stringify({ log: 'one\ntwo' });
  const header = 'Script completed\nWall time 0.4 seconds\nOutput:';
  const sections = [first + '\n' + second, header + '\n' + first + '[1,2]', first + '\n{"unfinished":', first + '\nplain text']
    .map((text) => ({ label: 'Result', tokens: 10, text }));
  const p = loadPage(data, { live: true, hash: '#transcript=1', storage: {}, fetch: (url) => new URL(url, 'http://x').searchParams.has('entry')
    ? { sections } : { file: 'a', version: 1, total: 1, rows: [{ i: 0, at: 0, kind: 'result', summary: 'Result', tokens: 40 }] } });
  await new Promise<void>((r) => setImmediate(r));
  const pane = () => String(p.el('tview').innerHTML);
  assert.match(pane(), /<div class="json-sequence"><pre data-hl="json">[\s\S]*?\}\{ inside a string[\s\S]*?<\/pre><div class="kv jt"><code>log<\/code><pre data-hl="auto">one\ntwo<\/pre>/);
  assert.match(pane(), /Output:<\/pre><div class="json-sequence"><pre data-hl="json">[\s\S]*?<\/pre><pre data-hl="json">\[\s*1,\s*2\s*\]<\/pre><\/div>/);
  assert.match(pane(), /\n\{&quot;unfinished&quot;:<\/pre>/);
  assert.match(pane(), /\nplain text<\/pre>/);
  p.el('tjson').checked = true; p.el('tjson').onchange();
  assert.doesNotMatch(pane(), /class="json-sequence"/);
  assert.match(pane(), /\n\{&quot;log&quot;:&quot;one\\ntwo&quot;\}<\/pre>/);
  assert.deepEqual(p.errors.map(String), []);
});

// The dialogs' settings are kept between visits: wrapping lines (on unless turned off) and raw JSON are one setting for
// both dialogs, which each takes up as it opens; raw entries are the transcript's own.
test('the dialogs keep their settings, and share wrap and raw JSON', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const storage = { 'context-treemap:raw': '1' };
  const answer = (url: string) => (new URL(url, 'http://x').searchParams.has('entry') ? { summary: 'row', sections: [] }
    : { file: 'a', version: 1, total: 1, rows: [{ i: 0, at: 0, kind: 'prompt', summary: 'R0', tokens: 1 }] });
  const p = loadPage(data, { live: true, fetch: answer, storage });
  const box = (id: string) => p.el(id);
  assert.deepEqual([box('dwrap').checked, box('twrap').checked, box('djson').checked, box('tjson').checked, box('traw').checked],
    [true, true, false, false, true], 'as stored, or by default');
  box('dwrap').checked = false; box('dwrap').onchange();
  box('djson').checked = true; box('djson').onchange();
  box('traw').checked = false; box('traw').onchange();
  assert.deepEqual(storage, { 'context-treemap:raw': '0', 'context-treemap:wrap': '0', 'context-treemap:rawjson': '1' });
  p.location.hash = '#transcript=1'; p.fire('hashchange');
  await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual([box('twrap').checked, box('tjson').checked], [false, true], 'the transcript takes up what the content dialog set');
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

// T opens the transcript dialog on the live page, but not while typing, with a modifier held, or on a static page.
test('T opens the transcript', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = (p: ReturnType<typeof loadPage>, k: string, more: MockEvent = {}) => { let prevented = false; p.fire('keydown', { key: k, target: {}, preventDefault() { prevented = true; }, ...more }); return prevented; };
  const p = loadPage(data, { live: true, fetch: () => ({ file: 'f', version: 1, total: 0, rows: [] }) });
  key(p, 't', { metaKey: true });
  key(p, 't', { target: { closest: (s) => (s.includes('input') ? {} : null) } });
  assert.doesNotMatch(p.location.hash, /transcript=1/, 'not with a modifier, nor while typing');
  assert.ok(key(p, 't'));
  assert.match(p.location.hash, /transcript=1/);
  for (const [label, target, detailOpen, k] of [
    ['session picker', { closest: (s) => s.includes('select') ? {} : null }, false, 't'],
    ['checkbox', { closest: (s) => s.includes('input') && !s.includes(':not([type="checkbox"])') ? {} : null }, false, 'T'],
    ['content dialog', {}, true, 't'],
  ] satisfies [string, MockTarget, boolean, string][]) {
    const focused = loadPage(data, { live: true, fetch: () => ({ file: 'f', version: 1, total: 0, rows: [] }) });
    focused.el('dlg').hidden = !detailOpen;
    focused.document.activeElement = target;
    focused.el('tlist').focus = () => { focused.document.activeElement = focused.el('tlist'); };
    assert.ok(key(focused, k, { target }), label);
    assert.match(focused.location.hash, /transcript=1/, label);
    focused.fire('hashchange');
    assert.equal(focused.el('tdlg').hidden, false, label);
    assert.equal(focused.document.activeElement, focused.el('tlist'), label);
    assert.deepEqual(focused.errors.map(String), []);
  }
  const still = loadPage(data, { live: false });
  key(still, 't');
  assert.doesNotMatch(still.location.hash, /transcript=1/, 'a static page has no transcript');
  assert.deepEqual([...p.errors, ...still.errors].map(String), []);
});


test('the picker preserves session order and the selected view when a session closes', () => {
  const open = { ...earlier, id: 's-open', time: '2026-01-12T09:30:00.000Z', open: true };
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier, open] };
  const p = loadPage(data, { live: true, hash: '#session=s-open' });
  const values = () => [...String(p.el('agent').innerHTML).matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);
  const before = values();
  assert.ok(before.indexOf('session=s-open') < before.indexOf('session=s-old'));
  const stream = p.streams.at(-1)!;
  stream.send({ ...data, session: 's-open' });
  stream.send({ ...data, session: 's-open', sessions: [earlier, { ...open, open: false }] });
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
