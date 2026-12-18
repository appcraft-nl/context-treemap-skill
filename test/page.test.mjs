// Browser-side page behavior with the generated page running in a stand-in DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { page } from '../scripts/lib/page.mjs';
import { run } from '../test-support/fixture-runner.mjs';

// The page's scripts run as it loads: they draw, read the URL and connect. Run them on a stand-in browser, where every
// element, the canvas and the event stream accept whatever the page asks of them, so an error in that start (a script
// that reads another's state before it exists, say) fails here and not only in a browser. Not how the page looks.
// Each stand-in is callable and keeps what the page sets on it; read as a number or string it is 0.
const standIn = () => {
  const own = new Map();
  return new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === 'then' ? undefined
      : own.has(k) ? own.get(k) : (own.set(k, standIn()), own.get(k))),
    set: (_, k, v) => (own.set(k, v), true),
    apply: () => standIn(),
    construct: () => standIn(),
  });
};
/**
 * Loads a page model's page at `hash`, live or static. Returns what its start and the callbacks it queued threw, its
 * location, the elements it asked for by id, its event streams, each with a send(model) that delivers a message, and
 * fire(type) for window events.
 */
// `fetch`: answers the page's requests (url -> JSON); every IntersectionObserver is in `observers`.
function loadPage(data, { live, hash = '', fetch = () => Promise.reject(new Error('offline')) }) {
  const script = page(data, live ? 'test-build' : null).match(/<script>\n([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'page has no inline script');
  const queued = [], errors = [], queue = (f) => (queued.push(f), queued.length), run = (f) => { try { f(); } catch (e) { errors.push(e); } };
  const listeners = {}, elements = new Map(), streams = [], observers = [], fetched = [], location = { hash, reload() {}, replace(h) { this.hash = h; } };
  const document = standIn();
  document.getElementById = (id) => elements.get(id) ?? (elements.set(id, standIn()), elements.get(id));
  for (const id of ['tdlg', 'side']) document.getElementById(id).addEventListener = (type, f) => (listeners[id + ':' + type] ??= []).push(f);
  document.getElementById('tfind').value = ''; // a text box starts empty
  function EventSource(url) {
    const s = standIn();
    s.url = url;
    s.send = (model) => { run(() => s.onmessage({ data: JSON.stringify({ ...model, details: undefined }) })); for (const f of queued.splice(0)) run(f); };
    streams.push(s);
    return s;
  }
  function IntersectionObserver(callback) { const o = { callback, observed: [], observe: (el) => o.observed.push(el), unobserve: (el) => o.observed.splice(o.observed.indexOf(el), 1), disconnect() {} }; observers.push(o); return o; }
  const fetchJson = (url) => { fetched.push(url); return Promise.resolve(fetch(url)).then((body) => ({ ok: body != null, json: async () => body, text: async () => JSON.stringify(body) })); };
  const g = { document, localStorage: standIn(), navigator: standIn(), EventSource, IntersectionObserver, fetch: fetchJson,
    location, devicePixelRatio: 1, addEventListener: (type, f) => (listeners[type] ??= []).push(f), URLSearchParams, structuredClone, Event: standIn(),
    setTimeout: queue, clearTimeout() {}, requestAnimationFrame: queue, cancelAnimationFrame() {}, console };
  g.window = g;
  run(() => runInNewContext(script, g, { filename: 'page.js' }));
  for (const f of queued.splice(0)) run(f);
  // fire(type, event): the page's window listeners for an event, such as hashchange.
  const fire = (type, event = {}) => { for (const f of listeners[type] ?? []) run(() => f(event)); for (const f of queued.splice(0)) run(f); };
  return { errors, location, document, el: (id) => elements.get(id), streams, observers, fetched, fire };
}

test('the page starts without errors: static, live, and live on a nested subagent', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.ok(data.agents.some((a) => a.depth > 1), 'the fixture has a nested agent');
  for (const [live, hash] of [[false, ''], [true, ''], [true, '#agent=a2'], [true, '#path=Messages']])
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

// Earlier sessions sit in a group of their own below main, each named by date and first prompt, with its agents under it.
const earlier = { id: 's-old', time: '2026-01-10T09:30:00.000Z', prompt: 'Fix the login bug', size: 120000,
  agents: [{ id: 'b1', name: 'helper', description: 'Help out', finished: true, parent: null, depth: 1 }] };
test('the picker lists earlier sessions apart from main, with their subagents', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  const [current, group] = html.split('<optgroup label="Earlier sessions">');
  assert.ok(group, 'no group for earlier sessions: ' + html);
  assert.equal([...current.matchAll(/<option/g)].length, 3, 'main and its two agents come first');
  const labels = [...group.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1].replace(/&amp;/g, '&'), m[2]]);
  assert.equal(labels.length, 2);
  assert.equal(labels[0][0], 'session=s-old');
  assert.match(labels[0][1], /Jan.*10.* — Fix the login bug$/);
  assert.deepEqual(labels[1], ['session=s-old&agent=b1', '\u00a0\u00a0↳ helper — Help out']);
});

// Picking an option opens the view its value names: an earlier session, one of its agents, or main.
test('picking an earlier session or its agent opens that view', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const p = loadPage(data, { live: true }), pick = (value) => { p.el('agent').onchange({ target: { value } }); return p.location.hash; };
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
  assert.equal(p.streams.at(-1).url, '/events?session=s-old&agent=b1');
  p.streams.at(-1).send({ ...data, session: 's-old', agent: 'b1' });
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
  assert.equal(p.streams.at(-1).url, '/events?agent=a1');
  p.streams.at(-1).send(agentModel);
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.location.hash, hash);
});

test('the content dialog orders entries by size and navigates them in that order', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const model = { ...data, nodes: [...data.nodes, { name: 'Test content', value: 60, content: 'test' }] };
  const rows = [{ i: 0, summary: 'Small', tokens: 10 }, { i: 1, summary: 'Large', tokens: 30 }, { i: 2, summary: 'Medium', tokens: 20 }];
  const p = loadPage(model, { live: true, fetch: (url) => new URL(url, 'http://x').searchParams.has('item')
    ? { sections: [{ label: 'Input', tokens: 1, input: { command: 'ls' } }] } : rows });
  p.fire('side:click', { target: { closest: (selector) => selector === '[data-cat]' ? { dataset: { cat: 'Test content' } } : null } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.deepEqual([...String(p.el('dlist').innerHTML).matchAll(/data-item="(\d+)"/g)].map((m) => Number(m[1])), [1, 2, 0]);
  assert.match(String(p.el('dview').innerHTML), /#2 ·/);
  p.fire('keydown', { key: 'ArrowDown', target: {}, preventDefault() {} }); await settle();
  assert.match(String(p.el('dview').innerHTML), /#3 ·/);
  assert.doesNotMatch(page(model, 'test-build'), /id="dsort"/);
});

// A transcript row's summary, as the list draws it.
const summary = (el) => /<span class="t">([^<]*)/.exec(el.innerHTML)[1];

// The transcript dialog: opened by the hash, rows in order from /transcript, the last selected (the session still runs)
// and only its text fetched, and new rows appended when the live page gets a new model; the selection follows them
// while it is on the last row.
test('the transcript dialog loads rows in order, the selected one\'s text, and appends new ones', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = data.nodes.flatMap(function all(n) { return [n, ...(n.children ?? []).flatMap(all)]; }).find((n) => n.content)?.content;
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10, key }, { i: 1, at: 1, kind: 'reply', summary: 'Second', tokens: 20 }];
  let total = 2;
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'full text ' + q.get('entry') }] };
    const from = Number(q.get('from'));
    return { file: 'fixture-exact', version: 1, total, rows: rows.slice(from, total) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  const list = p.el('tlist');
  list.focus = () => { p.document.activeElement = list; };
  list.insertBefore = (el) => {
    const classes = new Set(el.className.split(' '));
    el.classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) };
    el.focus = () => { p.document.activeElement = el; };
    inserted.push(el);
  };
  list.querySelector = (selector) => inserted.find((el) => selector === '.item.sel' ? el.classList.contains('sel') : selector === '.item[data-i="' + el.dataset.i + '"]') ?? null;
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.el('tdlg').hidden, false, 'opened by the hash');
  assert.deepEqual(inserted.map(summary), ['First', 'Second']);
  assert.match(inserted[0].innerHTML, /class="chip"/, 'a counted row has its tile\'s chip');
  assert.doesNotMatch(inserted[1].innerHTML, /class="chip"/);
  assert.deepEqual(p.fetched.filter((u) => u.includes('entry=')), ['/transcript?entry=1'], 'only the selected row\'s text: the last');
  assert.match(String(p.el('tview').innerHTML), /full text 1/);
  const press = async (k) => { p.fire('keydown', { key: k, target: {}, preventDefault() {} }); await settle(); };
  await press('ArrowUp');
  assert.match(String(p.el('tview').innerHTML), /full text 0/, 'the arrow keys move the selection');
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
  p.streams.at(-1).send({ ...data, usage: 'changed' });
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.deepEqual(inserted.map(summary), ['First', 'Second', 'Third']);
  assert.match(String(p.el('tview').innerHTML), /full text 2/, 'on the last row, the selection follows a new one');
  assert.match(p.location.hash, /transcript=1/, 'a live update keeps the dialog in the hash');

  await press('ArrowUp');
  rows.push({ i: 3, at: 3, kind: 'reply', summary: 'Fourth', tokens: 5 }); total = 4;
  p.streams.at(-1).send({ ...data, usage: 'changed again' });
  await settle();
  assert.equal(inserted.length, 4);
  assert.match(String(p.el('tview').innerHTML), /full text 1/, 'elsewhere, it stays');
});

// Every view opens at its last row, even when its rows take more than one page. The edge buttons move between them.
test('the transcript dialog opens every view at its last row and jumps to either end', async () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const rows = Array.from({ length: 450 }, (_, i) => ({ i, at: i, kind: 'reply', summary: 'Row ' + i, tokens: 1 }));
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of row ' + q.get('entry') }] };
    const from = Number(q.get('from')), limit = Number(q.get('limit'));
    return { file: 'x', version: 1, total: rows.length, rows: rows.slice(from, from + limit) };
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  const opened = async (hash, agents) => {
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
    const press = async (key, target = {}) => { p.fire('keydown', { key, target, preventDefault() {} }); await settle(); };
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
});

// The dialog's search: the server finds the rows, the list hides the others and marks the matches in what it shows, the
// first row found is selected, its button shows it among the rows around it, and Escape in the box lists every row
// again; both keep the row selected.
test('the transcript dialog searches its rows and marks the matches', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10 }, { i: 1, at: 1, kind: 'reply', summary: 'Second <b>', tokens: 20 }];
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('q')) return { file: 'fixture-exact', version: 1, total: 2, hits: q.get('q') === 'ond <' ? [1] : [] };
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of ' + rows[q.get('entry')].summary }] };
    return { file: 'fixture-exact', version: 1, total: 2, rows };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  p.el('tlist').insertBefore = (el) => {
    const cls = new Set(String(el.className).split(' '));
    el.classList = { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
    el.missing = () => cls.has('miss');
    inserted.push(el);
  };
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  const find = p.el('tfind'), type = async (text) => { find.value = text; find.oninput(); p.fire('flush'); await settle(); await settle(); };
  assert.equal(p.el('tctx').hidden, true, 'no search: no button');

  await type('ond <');
  assert.deepEqual(p.errors.map(String), []);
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
  const row = (i, summary, extra) => ({ i, at: i, kind: 'prompt', summary, tokens: 1, ...extra });
  let state = { file: 'a', version: 1, rows: [row(0, 'A0'), row(1, 'A1')] };
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams, from = Number(q.get('from')), limit = Number(q.get('limit'));
    if (q.has('entry')) return { summary: 'row', sections: [] };
    return { file: state.file, version: state.version, total: state.rows.length, rows: state.rows.slice(from, from + limit) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  p.el('tlist').insertBefore = (el) => inserted.push(el);
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const summaries = () => inserted.map(summary);
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1']);
  p.fire('keydown', { key: 'ArrowUp', target: {}, preventDefault() {} }); // the first row selected
  await settle();

  // Rebuilt: the same rows, now the first with a link to the agent it started, and one more.
  state = { file: 'a', version: 2, rows: [row(0, 'A0', { kind: 'call', agent: 'a1' }), row(1, 'A1'), row(2, 'A2')] };
  p.streams.at(-1).send({ ...data, usage: '1' });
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
  p.streams.at(-1).send({ ...data, usage: '2' });
  await settle();
  assert.deepEqual(summaries(), ['B0']);
  assert.deepEqual(p.errors.map(String), []);
});

// The live indicator, whose hover says whether the figures are exact and when the last reply came in, is live-only.
test('a static page says in its header whether the figures are exact, and as of when', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  assert.match(data.asOf, /^exact, last reply at /);
  const stat = (live) => String(loadPage(data, { live }).el('stat').innerHTML);
  assert.ok(stat(false).includes(data.asOf), stat(false));
  assert.ok(!stat(true).includes(data.asOf), 'the live page has it on the live indicator');
});

// T opens the transcript dialog on the live page, but not while typing, with a modifier held, or on a static page.
test('T opens the transcript', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = (p, k, more = {}) => { let prevented = false; p.fire('keydown', { key: k, target: {}, preventDefault() { prevented = true; }, ...more }); return prevented; };
  const p = loadPage(data, { live: true, fetch: () => ({ file: 'f', version: 1, total: 0, rows: [] }) });
  key(p, 't', { metaKey: true });
  key(p, 't', { target: { closest: (s) => (s.includes('input') ? {} : null) } });
  assert.doesNotMatch(p.location.hash, /transcript=1/, 'not with a modifier, nor while typing');
  assert.ok(key(p, 't'));
  assert.match(p.location.hash, /transcript=1/);
  const still = loadPage(data, { live: false });
  key(still, 't');
  assert.doesNotMatch(still.location.hash, /transcript=1/, 'a static page has no transcript');
  assert.deepEqual([...p.errors, ...still.errors].map(String), []);
});
