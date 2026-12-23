// The transcript view (live page only): every entry of the view shown, in order, in a full-height dialog laid out as
// the content dialog is: a list of rows on the left, the selected one in full on the right. Rows come from /transcript
// a page at a time as the list scrolls; the selected row's text is fetched when it is selected. Each row has a fixed
// label for its kind and, when a tile counts it, a chip with that tile's name in its hue, which opens it.
// The URL hash carries transcript=1, entry (a row index), and q (the search text). It is inlined ahead of client.js, which calls it
// as it starts: its state and constants exist by then, and it uses client.js's only once called.
// `rows`: the rows in the list, as the server built them (`version`) for its transcript (`file`); `chips`: what their
// chips were drawn from (chipTiles); `max`: the largest row, which the bars are scaled to; `sel`: the selected row; `shown`: the
// row (index:size) in the pane, also what a pending fetch checks it is still wanted; `cache`: fetched rows by index:size;
// `fetching`: the fetches on the way, by index:size, which selecting the row again waits for.
// The search box at the top narrows the list to the rows whose text holds what it has: `q`, and `re` that marks it in
// the list and the pane; `hits`: the rows the server found (null while there is no search); `mark`: the pane's current
// match (-1: its last), which Enter and Shift+Enter move, on to the next or previous row past the pane's ends.
// `target`: a pending jump to a row or the first or last visible entry, once enough pages have loaded. The dialog opens at the
// last row, and a selection on that row follows the rows that come after it.
/**
 * @typedef {{ rows: TimelineRow[], total: number, loading: boolean, view: string, file: string | null, version: number,
 *   chips: string, max: number, sel: number | null, shown: string | null, cache: Map<string, ContentItem>, fetching: Map<string, Promise<ContentItem | null>>,
 *   more: IntersectionObserver, q: string, re: RegExp | null, hits: Set<number> | null, mark: number, target: 'first' | 'last' | number | null }} TranscriptState
 */
/** @typedef {{ file: string, version: number, total: number, rows: TimelineRow[], changed?: number }} TranscriptPage */
/** @type {TranscriptState | null} */
let transcriptState = null;
// Whether the hash asks for the dialog (see applyHash and hashFor).
let transcriptShown = false;
const TRANSCRIPT_PAGE = 200;

// Open or close the dialog as the hash says; another view's transcript starts over, and the same one, shown again,
// goes to its latest entry and catches up with what it gained meanwhile.
/** @param {URLSearchParams} params */
function syncTranscript(params) {
  transcriptShown = params.get('transcript') === '1';
  const el = byId('tdlg');
  if (!transcriptShown) { el.hidden = true; return; }
  const entry = params.get('entry'), index = entry == null ? NaN : Number(entry);
  const row = entry?.trim() && Number.isSafeInteger(index) && index >= 0 ? index : null;
  const query = params.get('q') ?? '', q = query.trim() ? query : '';
  const fresh = transcriptState?.view !== shownView();
  const restore = fresh || (el.hidden ? row != null || !!q
    : transcriptState && (row !== transcriptHashRow(transcriptState) || q !== findText()));
  if (restore) resetTranscript(row, q);
  if (el.hidden) {
    el.hidden = false; tip.style.display = 'none';
    byId('tlist').focus({ preventScroll: true });
    transcriptSettings.forEach((sync) => sync()); // the content dialog may have changed the shared ones meanwhile
    if (!restore && transcriptState) { jumpTranscriptEdge(transcriptState, 'last'); refreshTranscript(); }
  }
}
/** @param {number | null} [row] @param {string} [q] */
async function resetTranscript(row = null, q = findText()) {
  transcriptState?.more.disconnect();
  /** @type {HTMLInputElement} */ (byId('tfind')).value = q;
  const list = byId('tlist');
  list.innerHTML = '<div id="tmore" class="note">Loading…</div>';
  byId('tview').innerHTML = '';
  list.classList.toggle('showraw', rawShown());
  const s = transcriptState = {
    rows: [], total: 0, loading: !!q, view: shownView(), file: null, version: 0, chips: chipTiles(), max: 1, sel: null, shown: null, cache: new Map(), fetching: new Map(),
    // The marker at the end of the list in view: the next page.
    more: new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting)) loadRows(s); }, { root: list, rootMargin: '400px' }),
    q: '', re: null, hits: null, mark: 0, target: row ?? (q ? 'first' : 'last'),
  };
  s.more.observe(byId('tmore'));
  contextButton(s);
  rememberTranscript(s);
  if (q) await search(s, q, false);
  if (s !== transcriptState) return;
  s.loading = false;
  loadRows(s);
}
/** @param {boolean} show */
function setTranscriptHash(show) { transcriptShown = show; location.hash = hashFor(names(viewRoot)); }
/** @param {string} [more] */
const transcriptUrl = (more = '') => '/transcript?' + [shownView(), more].filter(Boolean).join('&');
const rawShown = () => /** @type {HTMLInputElement} */ (byId('traw')).checked;
// The dialog's settings: raw entries its own, wrapping lines and raw JSON the content dialog's too. Set up by
// wireTranscript, each with what takes up a change.
/** @type {(() => void)[]} */
let transcriptSettings = [];
// What the search box has; only spaces is no search.
const findText = () => { const v = /** @type {HTMLInputElement} */ (byId('tfind')).value; return v.trim() ? v : ''; };
// The rows the list shows: raw ones only when asked for, and while searching only those found.
/** @param {TranscriptState} s */
const listedRows = (s) => s.rows.filter((r) => (rawShown() || r.kind !== 'raw') && (!s.hits || s.hits.has(r.i)));
// The selection is on the list's last row, and the list has every row.
/** @param {TranscriptState} s */
const onLastRow = (s) => s.sel != null && s.rows.length >= s.total && listedRows(s).at(-1)?.i === s.sel;
// Without a search, omit the last row so a reload still follows the end of the transcript.
/** @param {TranscriptState} s */
function transcriptHashRow(s) {
  if (s.target != null) return typeof s.target === 'number' ? s.target : null;
  return !findText() && onLastRow(s) ? null : s.sel;
}
/** @param {TranscriptState} s */
function rememberTranscript(s) {
  if (s !== transcriptState || !transcriptShown) return;
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get('transcript') !== '1' || viewValue(params.get('session'), params.get('agent')) !== s.view) return;
  const row = transcriptHashRow(s), q = findText();
  if (row == null) params.delete('entry'); else params.set('entry', String(row));
  if (q) params.set('q', q); else params.delete('q');
  const hash = '#' + params;
  // Replace only the hash, without triggering a hashchange and redrawing the entire page on each keystroke.
  if (location.hash !== hash) history.replaceState(null, '', hash);
}
/** @param {TranscriptState} s */
function selectLast(s) { const last = listedRows(s).at(-1); if (last && last.i !== s.sel) selectRow(s, last.i); }
// A jump to the end of the full transcript clears any search, and loads further pages if the target is not here yet.
/** @param {TranscriptState} s @param {'first' | 'last'} edge */
function jumpTranscriptEdge(s, edge) {
  /** @type {HTMLInputElement} */ (byId('tfind')).value = '';
  if (s.q) search(s, '', false);
  s.target = edge;
  rememberTranscript(s);
  selectTarget(s);
  if (s.target != null) loadRows(s);
}
/** @param {TranscriptState} s */
function selectTarget(s) {
  if (s.target == null || s.file == null) return;
  const rows = listedRows(s), complete = s.rows.length >= s.total;
  if (typeof s.target === 'number') {
    if (s.target >= s.rows.length && s.target < s.total) return;
    if (rows.some((r) => r.i === s.target)) return selectRow(s, s.target);
    s.target = s.q ? 'first' : 'last';
  }
  if (s.target === 'last' && !complete) return;
  const row = s.target === 'first' ? rows[0] : rows.at(-1);
  if (row) selectRow(s, row.i);
  else if (complete) { s.target = null; rememberTranscript(s); }
}
// The button that shows the selected row among the rows around it: only while a search lists the rows found and one is selected.
/** @param {TranscriptState} s */
function contextButton(s) { byId('tctx').hidden = !s.q || s.sel == null; }
// Clear the search, keeping the selected row (or else selecting where the dialog opens) and its place in the pane, with
// the list scrolled to it among the rows around it.
/** @param {TranscriptState} s */
async function clearSearch(s) {
  /** @type {HTMLInputElement} */ (byId('tfind')).value = '';
  await search(s, '', false);
  if (s !== transcriptState || s.q) return;
  if (s.sel == null) jumpTranscriptEdge(s, 'last');
  else byId('tlist').querySelector('.item[data-i="' + s.sel + '"]')?.scrollIntoView({ block: 'center' });
}
/** @param {TranscriptState} s */
function showCount(s) {
  const more = s.rows.length < s.total ? '…' : '';
  byId('tnote').textContent = s.hits ? listedRows(s).length + more + ' of ' + s.total + ' rows' : s.total + ' rows';
}
// The next page of rows, appended. `follow`: the list was scrolled to its end, so it stays there.
/**
 * @param {TranscriptState} s
 * @param {boolean} [follow]
 */
async function loadRows(s, follow) {
  if (s.loading) return;
  const selected = s.sel;
  s.loading = true;
  const page = await fetchRows(s.rows.length, TRANSCRIPT_PAGE, s.version);
  if (s !== transcriptState) return;
  const list = byId('tlist'), marker = byId('tmore');
  if (!page) { s.loading = false; marker.textContent = 'Could not reach the live server.'; return; }
  // Another transcript (the session /clear started), or this one rewritten: start over.
  if ((s.file != null && page.file !== s.file) || page.total < s.rows.length) return resetTranscript();
  const onLast = onLastRow(s);
  s.file = page.file; s.total = page.total;
  // Rebuilt since the rows on screen came: their chips, sizes and links may have changed, from the first it says.
  if (s.version && page.version !== s.version && s.rows.length) await refetchRows(s, page.changed ?? 0);
  if (s !== transcriptState) return;
  s.version = page.version;
  const max = Math.max(s.max, ...page.rows.map((r) => r.tokens));
  if (max > s.max) { s.max = max; redrawRows(s); } // the bars drawn so far are scaled to the new largest
  for (const row of page.rows) {
    s.rows.push(row);
    const el = document.createElement('div');
    el.className = 'item k-' + row.kind + (row.error ? ' err' : '') + (s.hits && !s.hits.has(row.i) ? ' miss' : '');
    el.dataset.i = String(row.i);
    el.tabIndex = -1;
    el.innerHTML = rowHtml(s, row);
    list.insertBefore(el, marker);
  }
  marker.textContent = s.rows.length < s.total ? 'Loading…' : '';
  showCount(s);
  if (s.target != null) selectTarget(s);
  // On the last row, the selection follows new ones.
  else if ((s.sel == null || onLast) && s.rows.length >= s.total) selectLast(s);
  if (follow && (s.sel === selected || onLastRow(s))) list.scrollTop = list.scrollHeight;
  s.loading = false;
  // Still room on screen: the marker stays in view and observers don't fire again for it.
  if (s.rows.length < s.total && (s.target != null || marker.getBoundingClientRect().top < list.getBoundingClientRect().bottom + 400)) loadRows(s, follow);
}
// A page of rows; `since`: the version the page has, so the server says which rows changed since (`changed`).
/**
 * @param {number} from
 * @param {number} limit
 * @param {number} [since]
 * @returns {Promise<TranscriptPage | null>}
 */
const fetchRows = (from, limit, since) => fetchJson(transcriptUrl('from=' + from + '&limit=' + limit + (since ? '&since=' + since : '')));
// The rows on screen from `first` on as the server has them now, drawn again, and the selected one in the pane if it
// changed (fetched again if its size did).
/**
 * @param {TranscriptState} s
 * @param {number} first
 */
async function refetchRows(s, first) {
  const selected = s.sel != null ? JSON.stringify(s.rows[s.sel]) : null;
  for (let from = first; from < s.rows.length; from += 500) {
    const page = await fetchRows(from, 500);
    if (!page || s !== transcriptState) return;
    for (const row of page.rows) if (row.i < s.rows.length) s.rows[row.i] = row;
  }
  const max = Math.max(1, ...s.rows.map((r) => r.tokens)), rescaled = max !== s.max;
  s.max = max; // before drawing: rowHtml scales the bars to it
  redrawRows(s, rescaled ? 0 : first); // another largest: the bars of every row
  if (s.sel != null && JSON.stringify(s.rows[s.sel]) !== selected) showSelected(s);
}
// The rows of the list from row `first` on drawn again (their chips, sizes and bars).
/**
 * @param {TranscriptState} s
 * @param {number} [first]
 */
function redrawRows(s, first = 0) {
  s.chips = chipTiles();
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (byId('tlist').querySelectorAll('.item'))) {
    const row = s.rows[Number(el.dataset.i)];
    if (row && row.i >= first) el.innerHTML = rowHtml(s, row);
  }
}
// The live page got a new model: when the tiles the chips name changed (rows drawn before the tree came, a tile
// renamed), the rows and the pane are drawn again; rows the transcript gained since are appended, if the list has them
// all.
function refreshTranscript() {
  const s = transcriptState;
  if (!s || !transcriptShown) return;
  if (s.chips !== chipTiles()) { redrawRows(s); showSelected(s); }
  if (s.loading || s.rows.length < s.total) return;
  const list = byId('tlist');
  loadRows(s, list.scrollTop + list.clientHeight >= list.scrollHeight - 8).then(() => { if (s.q) search(s, s.q, false); });
}
// Search the transcript for `q` (the server reads every row in full) and list only the rows found; '' lists all again.
// `jump`: a new search, so the first row found is selected, at its first match; a live update searches again in place.
/**
 * @param {TranscriptState} s
 * @param {string} q
 * @param {boolean} [jump]
 */
async function search(s, q, jump = true) {
  const previousQuery = s.q;
  s.q = q;
  if (q && jump) s.target = null;
  /** @type {Set<number> | null} */
  let hits = null;
  if (q) {
    const found = await fetchJson(transcriptUrl('q=' + encodeURIComponent(q)));
    if (found) hits = new Set(found.hits);
    if (s !== transcriptState || s.q !== q) return; // typed on, or another transcript, meanwhile
    if (!hits) { byId('tnote').textContent = 'Could not search.'; return; }
  }
  const onLast = !jump && q === previousQuery && onLastRow(s); // a live update may find rows after it
  const before = String(s.re);
  s.hits = hits; s.re = searchRe(q);
  const remark = String(s.re) !== before; // what is marked changed
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (byId('tlist').querySelectorAll('.item'))) {
    const row = s.rows[Number(el.dataset.i)];
    if (!row) continue;
    el.classList.toggle('miss', !!hits && !hits.has(row.i));
    if (remark) el.innerHTML = rowHtml(s, row); // its summary marked anew
  }
  showCount(s);
  contextButton(s);
  if (onLast) selectLast(s);
  if (remark && !jump) showSelected(s); // marked anew in place
  if (jump) {
    s.mark = 0; s.shown = null; // drawn again, at its first match
    const rows = listedRows(s);
    if (s.sel == null || !rows.some((r) => r.i === s.sel)) { s.sel = null; if (rows[0]) selectRow(s, rows[0].i); else showSelected(s); }
    else selectRow(s, s.sel);
  }
  rememberTranscript(s);
  // Rows found that the list doesn't have yet: the marker stays in view as the others are hidden, so it loads on.
  if (s.rows.length < s.total) loadRows(s);
}
// The pane's next (1) or previous (-1) match; past its ends, the next or previous row found, at its first or last.
/**
 * @param {TranscriptState} s
 * @param {number} step
 */
function stepMark(s, step) {
  const marks = byId('tview').querySelectorAll('mark'), at = [...marks].findIndex((m) => m.classList.contains('cur'));
  if (marks.length && at + step >= 0 && at + step < marks.length) return showMark(at + step);
  const rows = listedRows(s), i = rows.findIndex((r) => r.i === s.sel);
  const next = rows[i < 0 ? 0 : (i + step + rows.length) % rows.length]; // round from the last to the first
  if (!next) return;
  s.mark = step > 0 ? 0 : -1; s.shown = null;
  selectRow(s, next.i);
}
// Match `n` of the pane (-1: its last) the current one, scrolled to.
/** @param {number} n */
function showMark(n) {
  const marks = byId('tview').querySelectorAll('mark');
  if (!marks.length) return;
  const s = transcriptState;
  if (s) s.mark = n < 0 ? marks.length - 1 : Math.min(n, marks.length - 1);
  byId('tview').querySelector('mark.cur')?.classList.remove('cur');
  const m = marks[s ? s.mark : 0];
  m.classList.add('cur');
  m.scrollIntoView({ block: 'center', inline: 'nearest' });
}
const kindLabel = (/** @type {TimelineRow} */ row) => '<span class="kind">' + (row.kind === 'compact' ? 'compaction' : row.kind) + '</span>';
// The chip of the tile that counts a row, if one does.
/** @param {TimelineRow} row */
function chipHtml(row) {
  const node = row.key ? nodeFor(row.key) : null;
  return node ? '<a class="chip" data-key="' + esc(row.key) + '" data-entry="' + row.i + '" style="--c:hsl(' + node.hue + ' 62% 46%)" title="' + esc(names(node).join(' › ')) + '">' + esc(node.name) + '</a>' : '';
}
const sizeText = (/** @type {TimelineRow} */ row) => (row.key ? '' : '≈') + fmt(row.tokens);
// A row of the list: its kind and summary, its size, its number and time, its tile's chip, and a bar in that tile's hue.
/**
 * @param {TranscriptState} s
 * @param {TimelineRow} row
 */
function rowHtml(s, row) {
  const node = row.key ? nodeFor(row.key) : null;
  return '<span class="s" title="' + esc(row.summary) + '">' + kindLabel(row) + '<span class="t">' + markText(row.summary || '(empty)', s.re) + '</span></span>'
    + '<span class="v">' + sizeText(row) + '</span>'
    + '<span class="m">#' + (row.line ?? row.at + 1) + (row.time ? ' · ' + clock(row.time) : '') + (row.error ? ' · error' : '') + chipHtml(row) + '</span>'
    + bar(row.tokens, s.max, node?.hue ?? ITEM_HUE);
}
// The nodes of the current tree with content, by their key, indexed once per tree; `chips`: what a chip shows of each
// (its name, hue and path), so the rows are drawn again only when that changed.
/** @type {{ tree: PageNode | null, nodes: Map<string, PageNode>, chips: string }} */
let contentIndex = { tree: null, nodes: new Map(), chips: '' };
function contentNodes() {
  if (contentIndex.tree !== tree) {
    /** @type {Map<string, PageNode>} */
    const nodes = new Map();
    (/** @param {PageNode} n */ function walk(n) { if (n.content && !nodes.has(n.content)) nodes.set(n.content, n); n.children?.forEach(walk); })(tree);
    const chips = JSON.stringify([...nodes].map(([key, n]) => [key, n.name, n.hue, names(n)]));
    contentIndex = { tree, nodes, chips };
  }
  return contentIndex;
}
/**
 * @param {string} key
 * @returns {PageNode | null}
 */
const nodeFor = (key) => contentNodes().nodes.get(key) ?? null;
const chipTiles = () => contentNodes().chips;
/**
 * @param {TranscriptState} s
 * @param {number} i
 * @param {boolean} [focus]
 */
function selectRow(s, i, focus = false) {
  s.target = null;
  s.sel = i;
  rememberTranscript(s);
  const list = byId('tlist');
  const previous = /** @type {HTMLElement | null} */ (list.querySelector('.item.sel'));
  if (previous) { previous.classList.remove('sel'); previous.tabIndex = -1; }
  const el = /** @type {HTMLElement | null} */ (list.querySelector('.item[data-i="' + i + '"]'));
  if (el) {
    el.classList.add('sel');
    el.tabIndex = 0;
    if (focus || (previous && document.activeElement === previous) || document.activeElement === list) el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
  }
  contextButton(s);
  showSelected(s);
}
// The selected row in the pane: its head at once, its sections once fetched. Drawn again in place (keeping the pane's
// scroll) when its size is unchanged; a row whose size changed (a call whose result came in) is fetched again. A fetch
// that fails or gives up leaves a Retry link, and selecting the row again fetches it again.
/** @param {TranscriptState} s */
async function showSelected(s) {
  const row = s.sel != null ? s.rows[s.sel] : null, el = byId('tview');
  if (!row) { el.innerHTML = s.hits?.size === 0 ? '<p class="note">No rows hold this.</p>' : ''; s.shown = null; return; }
  const id = row.i + ':' + row.tokens, same = s.shown === id;
  s.shown = id;
  let item = s.cache.get(id) ?? null;
  if (!item) {
    el.innerHTML = paneHead(s, row) + '<p class="note">Loading…</p>';
    let fetching = s.fetching.get(id);
    if (!fetching) s.fetching.set(id, fetching = fetchJson(transcriptUrl('entry=' + row.i)).then((x) => { s.fetching.delete(id); if (x) s.cache.set(id, x); return x; }));
    item = await fetching;
    if (s !== transcriptState || s.shown !== id) return; // another row or transcript meanwhile
    if (!item) { el.innerHTML = paneHead(s, row) + '<p class="note">Could not load this entry. <a class="link" data-retry>Retry</a></p>'; s.shown = null; return; }
  }
  const top = el.scrollTop;
  el.innerHTML = paneHead(s, row) + sectionsHtml(item.sections, s.re);
  highlightIn(el);
  el.scrollTop = same ? top : 0;
  if (!s.re) return;
  if (same) el.querySelectorAll('mark')[s.mark]?.classList.add('cur'); // drawn again in place: the same match
  else showMark(s.mark);
}
/** @param {TranscriptState} s @param {TimelineRow} row */
const paneHead = (s, row) => '<p class="sum k-' + row.kind + '">' + kindLabel(row) + '#' + (row.line ?? row.at + 1) + (row.time ? ' · ' + clock(row.time) : '') + ' · ' + sizeText(row) + ' tokens'
  + (row.error ? ' · error' : '') + chipHtml(row)
  + (row.answers != null ? '<a class="m" data-goto="' + row.answers + '">answers #' + (s.rows[row.answers]?.line ?? (s.rows[row.answers]?.at ?? row.answers) + 1) + '</a>' : '')
  + (row.agent ? '<a class="m" data-agent="' + esc(row.agent) + '">its transcript</a>' : '') + '</p>';
/** @param {KeyboardEvent} e */
function transcriptKey(e) {
  const find = /** @type {HTMLInputElement} */ (byId('tfind')), s = transcriptState;
  // The browser's own find can't see rows the list hasn't loaded: the dialog's search instead.
  if (e.key === 'f' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); find.focus(); find.select(); return; }
  if (e.target === find) {
    if (e.key === 'Enter' && s?.hits) { e.preventDefault(); stepMark(s, e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape' && find.value) { e.preventDefault(); if (s) clearSearch(s); else find.value = ''; return; }
  }
  if (e.key === 'Escape') { e.preventDefault(); return setTranscriptHash(false); }
  if (/** @type {Element} */ (e.target).closest?.('select, input')) return;
  const edge = /** @type {Record<string, 'first' | 'last'>} */ ({ Home: 'first', g: 'first', End: 'last', G: 'last' })[e.key];
  if (edge && s && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    byId('tlist').focus({ preventScroll: true });
    return jumpTranscriptEdge(s, edge);
  }
  const step = /** @type {Record<string, number>} */ ({ ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 })[e.key];
  if (!step || !s) return;
  e.preventDefault();
  const rows = listedRows(s), at = rows.findIndex((r) => r.i === s.sel);
  const next = rows[Math.max(0, Math.min(rows.length - 1, at + step))];
  if (next) selectRow(s, next.i, true);
}
// The dialog's controls; client.js wires them as the page starts.
function wireTranscript() {
  byId('tclose').onclick = () => setTranscriptHash(false);
  const list = byId('tlist');
  list.tabIndex = -1;
  byId('tfirst').onclick = () => { if (transcriptState) { list.focus({ preventScroll: true }); jumpTranscriptEdge(transcriptState, 'first'); } };
  byId('tlast').onclick = () => { if (transcriptState) { list.focus({ preventScroll: true }); jumpTranscriptEdge(transcriptState, 'last'); } };
  byId('tctx').onclick = () => { if (transcriptState) clearSearch(transcriptState); };
  byId('tdlg').addEventListener('mousedown', (e) => { if (e.target === byId('tdlg')) setTranscriptHash(false); });
  const redrawPane = () => { if (transcriptState) { transcriptState.shown = null; showSelected(transcriptState); } };
  transcriptSettings = [
    storedToggle('traw', 'raw', false, (on) => { byId('tlist').classList.toggle('showraw', on); if (transcriptState) showCount(transcriptState); }),
    storedToggle('twrap', 'wrap', true, (on) => byId('tdlg').classList.toggle('wrap', on)),
    storedToggle('tjson', 'rawjson', false, redrawPane),
  ];
  // Searched as typing pauses.
  const find = /** @type {HTMLInputElement} */ (byId('tfind'));
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let typing;
  find.oninput = () => {
    if (transcriptState) rememberTranscript(transcriptState);
    clearTimeout(typing); typing = setTimeout(() => { if (transcriptState) search(transcriptState, findText()); }, 150);
  };
  byId('tdlg').addEventListener('click', (e) => {
    /** @param {string} sel */
    const at = (sel) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest(sel));
    const s = transcriptState;
    const chip = at('[data-key]'), node = chip && nodeFor(/** @type {string} */ (chip.dataset.key));
    if (node && chip) {
      transcriptShown = false;
      const target = node.children ? node : node.parent;
      const q = new URLSearchParams(hashFor(names(target ?? viewRoot)).slice(1));
      q.set('content', /** @type {string} */ (node.content)); q.delete('item');
      const source = chip.dataset.entry ?? '';
      if (view && view.key === node.content && view.source === Number(source) && view.sel != null) q.set('item', String(view.sel));
      q.set('source', source);
      location.hash = '#' + q;
      return;
    }
    if (at('[data-retry]') && s) return showSelected(s);
    const to = at('[data-goto]');
    if (to && s) return selectRow(s, Number(to.dataset.goto));
    const agent = at('[data-agent]');
    if (agent) return showAgent(agent.dataset.agent ?? null); // its transcript: the dialog stays open
    const item = at('#tlist .item');
    if (item && s) selectRow(s, Number(item.dataset.i), true);
  });
}
