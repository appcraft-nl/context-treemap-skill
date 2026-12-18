// The transcript view (live page only): every entry of the view shown, in order, in a full-height dialog laid out as
// the content dialog is: a list of rows on the left, the selected one in full on the right. Rows come from /transcript
// a page at a time as the list scrolls; the selected row's text is fetched when it is selected. Each row has a fixed
// label for its kind and, when a tile counts it, a chip with that tile's name in its hue, which opens it.
// The URL hash carries transcript=1 (applyHash opens and closes it). It is inlined ahead of client.js, which calls it
// as it starts: its state and constants exist by then, and it uses client.js's only once called.
// `rows`: the rows in the list, as the server built them (`version`) for its transcript (`file`); `tree`: the tree their
// chips were drawn from; `max`: the largest row, which the bars are scaled to; `sel`: the selected row; `shown`: the
// row (index:size) in the pane, also what a pending fetch checks it is still wanted; `cache`: fetched rows by index:size.
/**
 * @typedef {{ rows: TimelineRow[], total: number, loading: boolean, view: string, file: string | null, version: number,
 *   tree: PageNode | null, max: number, sel: number | null, shown: string | null, cache: Map<string, ContentItem>,
 *   more: IntersectionObserver }} TranscriptState
 */
/** @typedef {{ file: string, version: number, total: number, rows: TimelineRow[] }} TranscriptPage */
/** @type {TranscriptState | null} */
let transcriptState = null;
// Whether the hash asks for the dialog (see applyHash and hashFor).
let transcriptShown = false;
const TRANSCRIPT_PAGE = 200;

// Open or close the dialog as the hash says; another view's transcript starts over, and the same one, shown again,
// catches up with what it gained meanwhile.
/** @param {boolean} show */
function syncTranscript(show) {
  transcriptShown = show;
  const el = byId('tdlg');
  if (!show) { el.hidden = true; return; }
  const fresh = transcriptState?.view !== shownView();
  if (fresh) resetTranscript();
  if (el.hidden) {
    el.hidden = false; tip.style.display = 'none';
    // The content dialog may have changed the shared setting meanwhile.
    const wrap = /** @type {HTMLInputElement} */ (byId('twrap'));
    wrap.checked = store('wrap') !== '0'; el.classList.toggle('wrap', wrap.checked);
    if (!fresh) refreshTranscript();
  }
}
function resetTranscript() {
  transcriptState?.more.disconnect();
  const list = byId('tlist');
  list.innerHTML = '<div id="tmore" class="note">Loading…</div>';
  byId('tview').innerHTML = '';
  list.classList.toggle('showraw', rawShown());
  const s = transcriptState = {
    rows: [], total: 0, loading: false, view: shownView(), file: null, version: 0, tree, max: 1, sel: null, shown: null, cache: new Map(),
    // The marker at the end of the list in view: the next page.
    more: new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting)) loadRows(s); }, { root: list, rootMargin: '400px' }),
  };
  s.more.observe(byId('tmore'));
  loadRows(s);
}
/** @param {boolean} show */
function setTranscriptHash(show) { transcriptShown = show; location.hash = hashFor(names(viewRoot)); }
/** @param {string} [more] */
const transcriptUrl = (more = '') => '/transcript?' + [shownView(), more].filter(Boolean).join('&');
const rawShown = () => /** @type {HTMLInputElement} */ (byId('traw')).checked;
// The rows the list shows: raw ones only when asked for.
/** @param {TranscriptState} s */
const listedRows = (s) => (rawShown() ? s.rows : s.rows.filter((r) => r.kind !== 'raw'));
// The next page of rows, appended. `follow`: the list was scrolled to its end, so it stays there.
/**
 * @param {TranscriptState} s
 * @param {boolean} [follow]
 */
async function loadRows(s, follow) {
  if (s.loading) return;
  s.loading = true;
  const page = await fetchRows(s.rows.length, TRANSCRIPT_PAGE);
  s.loading = false;
  if (s !== transcriptState) return;
  const list = byId('tlist'), marker = byId('tmore');
  if (!page) { marker.textContent = 'Could not reach the live server.'; return; }
  // Another transcript (the session /clear started), or this one rewritten: start over.
  if ((s.file != null && page.file !== s.file) || page.total < s.rows.length) return resetTranscript();
  s.file = page.file; s.total = page.total;
  // Rebuilt since the rows on screen came: their chips, sizes and links may have changed.
  if (s.version && page.version !== s.version && s.rows.length) await refetchRows(s);
  s.version = page.version;
  const max = Math.max(s.max, ...page.rows.map((r) => r.tokens));
  if (max > s.max) { s.max = max; redrawRows(s); } // the bars drawn so far are scaled to the new largest
  for (const row of page.rows) {
    s.rows.push(row);
    const el = document.createElement('div');
    el.className = 'item k-' + row.kind + (row.error ? ' err' : '');
    el.dataset.i = String(row.i);
    el.innerHTML = rowHtml(s, row);
    list.insertBefore(el, marker);
  }
  marker.textContent = s.rows.length < s.total ? 'Loading…' : '';
  byId('tnote').textContent = s.total + ' rows';
  if (s.sel == null) { const first = listedRows(s)[0]; if (first) selectRow(s, first.i); }
  if (follow) list.scrollTop = list.scrollHeight;
  // Still room on screen: the marker stays in view and observers don't fire again for it.
  if (s.rows.length < s.total && marker.getBoundingClientRect().top < list.getBoundingClientRect().bottom + 400) loadRows(s, follow);
}
/**
 * @param {number} from
 * @param {number} limit
 * @returns {Promise<TranscriptPage | null>}
 */
async function fetchRows(from, limit) {
  try { const r = await fetch(transcriptUrl('from=' + from + '&limit=' + limit)); if (r.ok) return await r.json(); } catch {}
  return null;
}
// The rows on screen as the server has them now, drawn again.
/** @param {TranscriptState} s */
async function refetchRows(s) {
  for (let from = 0; from < s.rows.length; from += 500) {
    const page = await fetchRows(from, 500);
    if (!page || s !== transcriptState) return;
    for (const row of page.rows) if (row.i < s.rows.length) s.rows[row.i] = row;
  }
  s.max = Math.max(1, ...s.rows.map((r) => r.tokens));
  redrawRows(s);
}
// Every row of the list drawn again, and the selected one in the pane (fetched again if its size changed).
/** @param {TranscriptState} s */
function redrawRows(s) {
  s.tree = tree;
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (byId('tlist').querySelectorAll('.item'))) {
    const row = s.rows[Number(el.dataset.i)];
    if (row) el.innerHTML = rowHtml(s, row);
  }
  showSelected(s);
}
// The live page got a new model: rows drawn before its tree came get their chips, and rows the transcript gained
// since are appended, if the list has them all.
function refreshTranscript() {
  const s = transcriptState;
  if (!s || !transcriptShown) return;
  if (s.tree !== tree) redrawRows(s);
  if (s.rows.length < s.total) return;
  const list = byId('tlist');
  loadRows(s, list.scrollTop + list.clientHeight >= list.scrollHeight - 8);
}
const kindLabel = (/** @type {TimelineRow} */ row) => '<span class="kind">' + (row.kind === 'compact' ? 'compaction' : row.kind) + '</span>';
// The chip of the tile that counts a row, if one does.
/** @param {TimelineRow} row */
function chipHtml(row) {
  const node = row.key ? nodeFor(row.key) : null;
  return node ? '<a class="chip" data-key="' + esc(row.key) + '" style="--c:hsl(' + node.hue + ' 62% 46%)" title="' + esc(names(node).join(' › ')) + '">' + esc(node.name) + '</a>' : '';
}
const sizeText = (/** @type {TimelineRow} */ row) => (row.key ? '' : '≈') + fmt(row.tokens);
// A row of the list: its kind and summary, its size, its number and time, its tile's chip, and a bar in that tile's hue.
/**
 * @param {TranscriptState} s
 * @param {TimelineRow} row
 */
function rowHtml(s, row) {
  const node = row.key ? nodeFor(row.key) : null;
  return '<span class="s" title="' + esc(row.summary) + '">' + kindLabel(row) + '<span class="t">' + esc(row.summary || '(empty)') + '</span></span>'
    + '<span class="v">' + sizeText(row) + '</span>'
    + '<span class="m">#' + (row.i + 1) + (row.time ? ' · ' + clock(row.time) : '') + (row.error ? ' · error' : '') + chipHtml(row) + '</span>'
    + bar(row.tokens, s.max, node?.hue ?? ITEM_HUE);
}
// The node of the current tree whose tile has content `key`; the tree's keys are indexed once per tree.
/** @type {{ tree: PageNode | null, nodes: Map<string, PageNode> }} */
let contentIndex = { tree: null, nodes: new Map() };
/**
 * @param {string} key
 * @returns {PageNode | null}
 */
function nodeFor(key) {
  if (contentIndex.tree !== tree) {
    /** @type {Map<string, PageNode>} */
    const nodes = new Map();
    (/** @param {PageNode} n */ function walk(n) { if (n.content && !nodes.has(n.content)) nodes.set(n.content, n); n.children?.forEach(walk); })(tree);
    contentIndex = { tree, nodes };
  }
  return contentIndex.nodes.get(key) ?? null;
}
/**
 * @param {TranscriptState} s
 * @param {number} i
 */
function selectRow(s, i) {
  s.sel = i;
  const list = byId('tlist');
  list.querySelector('.item.sel')?.classList.remove('sel');
  const el = list.querySelector('.item[data-i="' + i + '"]');
  el?.classList.add('sel');
  el?.scrollIntoView({ block: 'nearest' });
  showSelected(s);
}
// The selected row in the pane: its head at once, its sections once fetched. Drawn again in place (keeping the pane's
// scroll) when its size is unchanged; a row whose size changed (a call whose result came in) is fetched again.
/** @param {TranscriptState} s */
async function showSelected(s) {
  const row = s.sel != null ? s.rows[s.sel] : null, el = byId('tview');
  if (!row) { el.innerHTML = ''; s.shown = null; return; }
  const id = row.i + ':' + row.tokens, same = s.shown === id;
  s.shown = id;
  let item = s.cache.get(id);
  if (!item) {
    if (same) return; // being fetched
    el.innerHTML = paneHead(row) + '<p class="note">Loading…</p>';
    try { const r = await fetch(transcriptUrl('entry=' + row.i)); if (r.ok) item = await r.json(); } catch {}
    if (s !== transcriptState || s.shown !== id) return; // another row or transcript meanwhile
    if (!item) { el.innerHTML = paneHead(row) + '<p class="note">Could not load this entry.</p>'; s.shown = null; return; }
    s.cache.set(id, item);
  }
  const top = el.scrollTop;
  el.innerHTML = paneHead(row) + item.sections.map((x) => '<h4>' + esc(x.label) + ' · ≈' + fmt(x.tokens) + '</h4>' + sectionHtml(x)).join('');
  el.scrollTop = same ? top : 0;
}
/** @param {TimelineRow} row */
const paneHead = (row) => '<p class="sum">' + kindLabel(row) + '#' + (row.i + 1) + (row.time ? ' · ' + clock(row.time) : '') + ' · ' + sizeText(row) + ' tokens'
  + (row.error ? ' · error' : '') + chipHtml(row)
  + (row.answers != null ? '<a class="m" data-goto="' + row.answers + '">answers #' + (row.answers + 1) + '</a>' : '')
  + (row.agent ? '<a class="m" data-agent="' + esc(row.agent) + '">its transcript</a>' : '') + '</p>';
/** @param {KeyboardEvent} e */
function transcriptKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); return setTranscriptHash(false); }
  if (/** @type {Element} */ (e.target).closest?.('select, input')) return;
  const step = /** @type {Record<string, number>} */ ({ ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 })[e.key];
  const s = transcriptState;
  if (!step || !s) return;
  e.preventDefault();
  const rows = listedRows(s), at = rows.findIndex((r) => r.i === s.sel);
  const next = rows[Math.max(0, Math.min(rows.length - 1, at + step))];
  if (next) selectRow(s, next.i);
}
// The dialog's controls; client.js wires them as the page starts.
function wireTranscript() {
  byId('tclose').onclick = () => setTranscriptHash(false);
  byId('tdlg').addEventListener('mousedown', (e) => { if (e.target === byId('tdlg')) setTranscriptHash(false); });
  const raw = /** @type {HTMLInputElement} */ (byId('traw')), wrap = /** @type {HTMLInputElement} */ (byId('twrap'));
  raw.checked = store('raw') === '1';
  raw.onchange = () => { store('raw', raw.checked ? '1' : '0'); byId('tlist').classList.toggle('showraw', raw.checked); };
  // The content dialog's setting: one for both.
  wrap.onchange = () => { store('wrap', wrap.checked ? '1' : '0'); byId('tdlg').classList.toggle('wrap', wrap.checked); };
  byId('tdlg').addEventListener('click', (e) => {
    /** @param {string} sel */
    const at = (sel) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest(sel));
    const s = transcriptState;
    const chip = at('[data-key]'), node = chip && nodeFor(/** @type {string} */ (chip.dataset.key));
    if (node) { transcriptShown = false; const target = node.children ? node : node.parent; if (target) go(target); if (hasDetail(node)) openNode(node); return; }
    const to = at('[data-goto]');
    if (to && s) return selectRow(s, Number(to.dataset.goto));
    const agent = at('[data-agent]');
    if (agent) return showAgent(agent.dataset.agent ?? null); // its transcript: the dialog stays open
    const item = at('#tlist .item');
    if (item && s) selectRow(s, Number(item.dataset.i));
  });
}
