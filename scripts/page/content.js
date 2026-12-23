// What a tile holds (live page only): its summary in the sidebar and the dialog listing its items. Inlined ahead of
// client.js, which opens it (openContent) and refreshes it on every new model (refreshContent).
// The sidebar shows a short summary (count, total, heaviest items); the dialog lists every item on the left and shows
// the selected one in full on the right. The list comes from /content?key=…, each item's text from &item=N.
// The URL hash holds the open content key, the selected item index and its originating transcript row.
// The open tile, replaced whole when another one opens: { key, title, ref, list (rows, or null), status (a STATUS key
// or null), raw (the list as last received), sel (index of the selected item), cache (item fetches by index:size),
// shown (the index:size on screen, also what a pending fetch checks it is still wanted), fetching (item fetches on the
// way, by index:size, which selecting the item again waits for), seq (list fetches) }.
/** @type {ContentView | null} */
let view = null;
const STATUS = { loading: 'Loading…', error: 'Could not reach the live server.', empty: 'Nothing in the transcript for this tile.' };
const ITEM_HUE = 330;
/**
 * @param {string} key
 * @param {number | null} [item]
 */
const contentUrl = (key, item) => '/content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : '')
  + (shownView() && '&' + shownView());
/** @param {ContentRow[]} list */
const countLine = (list) => list.length + ' item' + (list.length === 1 ? '' : 's') + ' · ≈' + fmt(list.reduce((s, x) => s + x.tokens, 0)) + ' tokens';
/**
 * @param {string} key
 * @param {string} title
 * @param {string | undefined} ref
 * @param {number | null} [item]
 * @param {number | null} [source]
 */
function openContent(key, title, ref, item = null, source = null) {
  if (view?.key === key) Object.assign(view, { title, ref });
  else view = { key, title, ref, list: null, status: 'loading', raw: null, sel: null, source: null, cache: new Map(), fetching: new Map(), shown: null, seq: 0 };
  openRef = null;
  renderContent(view); byId('side').scrollTop = 0;
  if (source != null) view.source = source;
  if (item != null) view.sel = item;
  openDialog(view);
  refreshContent();
}
// Fetch the list again; re-render only when it changed, so reading isn't disturbed by live updates.
async function refreshContent() {
  const v = view;
  if (!v) return;
  const seq = ++v.seq;
  const raw = await fetchText(contentUrl(v.key), (r) => r.ok || r.status === 404);
  if (v !== view || seq !== v.seq || (raw === v.raw && raw != null)) return;
  v.raw = raw; v.list = raw != null ? JSON.parse(raw) : null;
  v.status = raw == null ? 'error' : v.list?.length ? null : 'empty';
  if (v.status) v.list = null;
  const side = byId('side'), scroll = side.scrollTop;
  renderContent(v); side.scrollTop = scroll;
  if (!dlgEl.hidden) renderDialog(v, v.shown == null);
}
/** @param {ContentView} v */
function renderContent(v) { // the sidebar summary
  const el = byId('detail');
  const head = '<button class="close" title="Close (Esc)">×</button><h3>' + esc(v.title) + '</h3>'
    + (detailOf(v.ref) ? '<p class="note"><span class="link" data-ref="' + esc(v.ref) + '">What it is (description, schema)</span></p>' : '');
  if (v.status) { el.innerHTML = head + '<p class="note">' + STATUS[v.status] + '</p>'; return; }
  const list = v.list, top = list.slice().sort((a, b) => b.tokens - a.tokens).slice(0, 5), mx = Math.max(1, top[0].tokens);
  el.innerHTML = head + '<p class="note">' + countLine(list) + ', as the tile counts them</p>'
    + '<p class="actions"><button class="btn" data-dialog>Show ' + (list.length === 1 ? 'it' : 'all ' + list.length) + '</button></p>'
    + (list.length > 1 ? '<h4>Heaviest</h4>' + top.map((x) => row({ name: x.summary || contentNumber(x), title: x.summary, value: x.tokens }, mx, ITEM_HUE, { attrs: ' data-item="' + x.i + '"' })).join('') : '');
}

// ---------- the dialog ----------
const dlgEl = byId('dlg');
// Lines are wrapped unless turned off, in both dialogs; openDialog takes up a change the transcript made.
const syncWrap = storedToggle('dwrap', 'wrap', true, (on) => dlgEl.classList.toggle('wrap', on));
// JSON as it is, not as a tree (json.js): one setting for both dialogs, read as each draws.
const rawJson = () => store('rawjson') === '1';
const syncJson = storedToggle('djson', 'rawjson', false, () => { if (view) { view.shown = null; loadItem(view); } });
byId('dclose').onclick = () => closeDialog();
byId('dtranscript').onclick = () => openContentTranscript();
dlgEl.addEventListener('mousedown', (e) => { if (e.target === dlgEl) closeDialog(); }); // a click outside the box
byId('dview').addEventListener('click', (e) => {
  const at = (/** @type {string} */ sel) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest(sel));
  if (at('[data-retry]')) { if (view) loadItem(view); return; }
  const b = at('[data-agent]');
  if (b) { closeDialog(); showAgent(b.dataset.agent ?? null); }
});
byId('dlist').addEventListener('click', (e) => {
  const r = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest('[data-item]'));
  if (r && view) select(view, Number(r.dataset.item));
});
const ordered = () => view?.list ? view.list.slice().sort((a, b) => b.tokens - a.tokens) : [];
/**
 * @param {ContentView} v
 * @param {number} [item]
 */
function openDialog(v, item) {
  if (item != null) { v.sel = item; v.source = null; }
  syncWrap(); syncJson(); // the transcript may have changed them: drawn again, as they say
  dlgEl.hidden = false; tip.style.display = 'none';
  setContentHash(v);
  renderDialog(v, true);
}
function closeDialog() { dlgEl.hidden = true; setContentHash(null); }

/** @param {ContentRow} row */
const contentLinks = (row) => row.links ?? (row.entry != null && row.line != null ? [{ entry: row.entry, line: row.line }] : []);
/** @param {ContentRow} row @param {number | null} [source] */
function contentNumber(row, source = null) {
  const links = contentLinks(row), selected = links.find((link) => link.entry === source);
  const lines = selected ? [selected.line] : [...new Set(links.map((link) => link.line))];
  return lines.length ? lines.map((line) => '#' + line).join(', ') : 'Item ' + (row.i + 1);
}
const selectedTranscriptEntry = () => {
  const row = view?.sel != null ? view.list?.[view.sel] : null;
  return row && contentLinks(row).some((link) => link.entry === view?.source) ? view?.source : row?.entry;
};
const syncContentTranscriptButton = () => { byId('dtranscript').hidden = selectedTranscriptEntry() == null; };
function openContentTranscript() {
  const entry = selectedTranscriptEntry();
  if (entry == null) return setTranscriptHash(true);
  // One history step, keeping the view and zoom path. Back reopens the content dialog at this selection.
  const q = new URLSearchParams(location.hash.slice(1));
  q.delete('content'); q.delete('item'); q.delete('source'); q.delete('q');
  q.set('transcript', '1'); q.set('entry', String(entry));
  location.hash = '#' + q;
}

// Keep the source row as well as the tile index, so grouped calls can return to their selected result.
/** @param {ContentView | null} v @param {boolean} [replace] */
function setContentHash(v, replace = false) {
  const params = new URLSearchParams(location.hash.slice(1));
  if (v) params.set('content', v.key); else params.delete('content');
  if (v?.sel != null) params.set('item', String(v.sel)); else params.delete('item');
  if (v?.source != null) params.set('source', String(v.source)); else params.delete('source');
  const hash = '#' + params;
  if ((location.hash || '#') === hash) return;
  if (replace) history.replaceState(null, '', hash); else location.hash = hash;
}
/** @param {ContentView} v */
function rememberContent(v) {
  if (!dlgEl.hidden && v === view && new URLSearchParams(location.hash.slice(1)).get('content') === v.key) setContentHash(v, true);
}
/** @param {URLSearchParams} params */
function syncContent(params) {
  const key = params.get('content');
  if (!key) { dlgEl.hidden = true; return; }
  if (pending) return; // the selected session or agent's model has not arrived yet
  const selected = indexParam(params.get('item')), source = indexParam(params.get('source'));
  if (view?.key === key) {
    if (!dlgEl.hidden && view.sel === selected && view.source === source) return;
    view.sel = selected; view.source = source;
    openDialog(view);
    return;
  }
  const node = nodeFor(key);
  if (node) openContent(key, node.full || node.name, node.ref, selected, source);
  else dlgEl.hidden = true;
}
// Draw the list (keeping its scroll unless reveal is set, which scrolls the selection into view) and the selected item.
/**
 * @param {ContentView} v
 * @param {boolean} [reveal]
 */
function renderDialog(v, reveal) {
  const list = byId('dlist');
  byId('dtitle').textContent = v.title;
  byId('dnote').textContent = v.status ? STATUS[v.status] : countLine(v.list);
  if (v.status) { syncContentTranscriptButton(); list.innerHTML = ''; byId('dview').innerHTML = '<p class="note">' + STATUS[v.status] + '</p>'; v.shown = null; return; }
  const items = ordered(), mx = Math.max(1, ...items.map((x) => x.tokens));
  if (v.source != null) {
    const current = v.sel == null ? null : v.list[v.sel];
    const matching = current && contentLinks(current).some((link) => link.entry === v.source) ? current
      : items.find((row) => contentLinks(row).some((link) => link.entry === v.source));
    if (matching) v.sel = matching.i;
    else v.source = null;
  }
  if (v.sel == null || !v.list[v.sel]) v.sel = items[0].i;
  v.source ??= v.list[v.sel].entry ?? null;
  rememberContent(v); syncContentTranscriptButton();
  const scroll = list.scrollTop;
  list.innerHTML = items.map((x) => '<div class="item' + (x.i === v.sel ? ' sel' : '') + (x.error ? ' err' : '') + '" data-item="' + x.i + '">'
    + '<span class="s" title="' + esc(x.summary) + '">' + esc(x.summary || '(empty)') + '</span><span class="v">' + fmt(x.tokens) + '</span>'
    + '<span class="m">' + contentNumber(x) + (x.time ? ' · ' + clock(x.time) : '') + (x.error ? ' · error' : '') + '</span>'
    + bar(x.tokens, mx, ITEM_HUE) + '</div>').join('');
  list.scrollTop = scroll;
  if (reveal) list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  loadItem(v);
}
/**
 * @param {ContentView} v
 * @param {number} i
 */
function select(v, i) {
  if (v.sel !== i) v.source = v.list?.[i]?.entry ?? null;
  v.sel = i;
  rememberContent(v); syncContentTranscriptButton();
  for (const r of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#dlist .item'))) r.classList.toggle('sel', Number(r.dataset.item) === i);
  document.querySelector('#dlist .sel')?.scrollIntoView({ block: 'nearest' });
  loadItem(v);
}
// Show the selected item, fetching it unless cached; an item whose size changed (a call whose result came in) is fetched
// again. A fetch that fails or gives up leaves a Retry link, and selecting the item again fetches it again.
/** @param {ContentView} v */
async function loadItem(v) {
  const sel = v.sel;
  if (v.status || sel == null) return;
  const row = v.list[sel];
  if (!row) return;
  const size = row.tokens, id = sel + ':' + size + ':' + JSON.stringify(contentLinks(row)), shown = id + ':' + v.source, el = byId('dview');
  if (v.shown === shown) return;
  v.shown = shown;
  let item = v.cache.get(id) ?? null;
  if (!item) {
    el.innerHTML = '<p class="note">Loading…</p>';
    let fetching = v.fetching.get(id);
    if (!fetching) v.fetching.set(id, fetching = fetchJson(contentUrl(v.key, sel)).then((x) => { v.fetching.delete(id); if (x) v.cache.set(id, x); return x; }));
    item = await fetching;
    if (v !== view || v.shown !== shown) return; // another tile or item was opened meanwhile
    if (!item) { el.innerHTML = '<p class="note">Could not load this item. <a class="link" data-retry>Retry</a></p>'; v.shown = null; return; }
  }
  const showSources = item.sections.length > 1 && item.sections.some((s) => s.source);
  el.innerHTML = (showSources ? '' : '<p class="sum">' + contentNumber(row, v.source) + (item.time ? ' · ' + clock(item.time) : '') + ' · ≈' + fmt(size) + ' tokens' + (item.error ? ' · error' : '') + '</p>')
    + (item.agent ? '<p class="actions"><button class="btn" data-agent="' + esc(item.agent) + '">Show this subagent\'s context</button></p>' : '')
    + sectionsHtml(item.sections, null, showSources);
  highlightIn(el);
  el.scrollTop = 0;
}
// An item's sections under their heads; a call's file (Read, Write, Edit) says what language its arguments and result are
// in, from its input or, for a transcript's result row, its own `path`.
/**
 * @param {ContentItem['sections']} sections
 * @param {RegExp | null} [re]
 * @param {boolean} [showSources]
 */
function sectionsHtml(sections, re = null, showSources = false) {
  const path = sections.find((x) => x.input)?.input?.file_path;
  return sections.map((x) => {
    const source = showSources ? x.source : undefined;
    const head = source ? '<p class="sum">#' + source.line + (source.time ? ' · ' + clock(source.time) : '') + ' · ≈' + fmt(x.tokens) + ' tokens' + (source.error ? ' · error' : '') + '</p>' : '';
    return head + '<h3>' + esc(x.label) + (source ? '' : ' · ≈' + fmt(x.tokens)) + '</h3>' + sectionHtml(x, re, x.path ?? path);
  }).join('');
}
// An item's section: a call's input as one row per argument, or a text below the images it holds; what `re` finds marked,
// and each <pre> saying what it holds, for highlightIn (highlight.js) to colour. JSON whose strings hold text or JSON
// of their own is drawn as a tree (json.js), unless raw JSON is asked for: a text in no other language, an argument
// that isn't a string, and one that is but holds JSON and isn't a file's text or code.
/**
 * @param {ContentItem['sections'][number]} x
 * @param {RegExp | null} re
 * @param {unknown} path the call's file_path
 */
function sectionHtml(x, re, path) {
  const mark = (/** @type {string} */ s) => markText(s, re), raw = rawJson();
  const pre = (/** @type {string} */ t, /** @type {string} */ attrs) => preHtml(t, attrs, mark);
  if (x.input) return '<div class="kv">' + (Object.entries(x.input).map(([k, v]) => {
    const inner = !raw && typeof v === 'string' && !HL_ARGS[k] ? jsonIn(v) : undefined;
    return '<code>' + mark(k) + (inner ? '<span class="jnote">JSON in a string</span>' : '') + '</code>'
      + (inner ? jsonTreeHtml(inner, mark, path, 1)
        : typeof v === 'string' ? pre(v, argAttrs(k, path))
        : !raw && jsonNeedsTree(v) ? jsonTreeHtml(/** @type {object} */ (v), mark, path)
        : pre(JSON.stringify(v, null, 2), ' data-hl="json"'));
  }).join('') || '<code>(no arguments)</code><span></span>') + '</div>';
  const images = (x.images ?? []).map((u) => '<img class="shot" src="' + esc(u) + '" alt="">').join('');
  const text = x.text ?? '';
  const parseJson = !raw && (langOf(path) ?? 'json') === 'json';
  // Codex script results may prefix JSON with execution metadata and a truncation warning.
  // Only split when the remaining payload is complete JSON.
  const scriptHeader = parseJson ? /^Script completed\r?\nWall time [^\r\n]+\r?\nOutput:[ \t]*\r?\n/.exec(text)?.[0] ?? '' : '';
  const warningHeader = parseJson ? /^\s*Warning: truncated output \(original token count: \d+\)\r?\nTotal output lines: \d+\r?\n/.exec(text.slice(scriptHeader.length))?.[0] ?? '' : '';
  const header = scriptHeader + warningHeader;
  const payload = text.slice(header.length);
  const json = parseJson ? jsonIn(payload) : undefined;
  const sequence = parseJson && !json ? jsonSequence(payload) : undefined;
  const body = sequence ? '<div class="json-sequence">' + sequence.map((entry) => jsonNeedsTree(entry)
    ? jsonTreeHtml(entry, mark, path) : pre(JSON.stringify(entry, null, 2), ' data-hl="json"')).join('') + '</div>'
    : json && jsonNeedsTree(json) ? jsonTreeHtml(json, mark, path)
    : json && header ? pre(JSON.stringify(json, null, 2), ' data-hl="json"') : pre(text, textAttrs(path));
  return images + ((json || sequence) && header ? pre(header.trimEnd(), '') : '') + body
    + (x.cut ? '<p class="note">… ' + x.cut + ' more characters not shown.</p>' : '');
}
/** @param {KeyboardEvent} e */
function dialogKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); return closeDialog(); }
  if (/** @type {Element} */ (e.target).closest?.('select, input')) return;
  const step = /** @type {Record<string, number>} */ ({ ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 })[e.key];
  const v = view;
  if (!step || !v?.list) return;
  e.preventDefault();
  const items = ordered(), at = items.findIndex((x) => x.i === v.sel);
  const next = items[Math.max(0, Math.min(items.length - 1, at + step))];
  if (next) select(v, next.i);
}
