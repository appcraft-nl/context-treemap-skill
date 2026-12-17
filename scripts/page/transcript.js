// The transcript view (live page only): every entry of the view shown, top to bottom, in a full-height dialog. Rows
// come from /transcript a page at a time as the list scrolls; a row's text is fetched once it is on screen. Each row
// has a fixed label for its kind and, when a tile counts it, a chip with that tile's name in its hue, which opens it.
// The URL hash carries transcript=1 (applyHash opens and closes it). It is inlined ahead of client.js, which calls it
// as it starts: its state and constants exist by then, and it uses client.js's only once called.
/**
 * @typedef {{ rows: TimelineRow[], total: number, loading: boolean, view: string, full: Map<number, ContentItem>,
 *   seen: IntersectionObserver, more: IntersectionObserver }} TranscriptState
 */
/** @type {TranscriptState | null} */
let transcriptState = null;
// Whether the hash asks for the dialog (see applyHash and hashFor).
let transcriptShown = false;
const TRANSCRIPT_PAGE = 200, TRANSCRIPT_CUT = 3000;
/** @type {Record<TimelineRow['kind'], string>} */
const KIND_LABELS = { prompt: 'prompt', reply: 'reply', thinking: 'thinking', call: 'call', result: 'result', attachment: 'attachment',
  system: 'system', compact: 'compaction', raw: 'raw' };

// Open or close the dialog as the hash says; another view's transcript starts over.
/** @param {boolean} show */
function syncTranscript(show) {
  transcriptShown = show;
  const el = byId('tdlg');
  if (!show) { el.hidden = true; return; }
  if (transcriptState?.view !== shownView()) resetTranscript();
  if (el.hidden) { el.hidden = false; tip.style.display = 'none'; }
}
function resetTranscript() {
  transcriptState?.seen.disconnect(); transcriptState?.more.disconnect();
  const list = byId('tlist');
  list.innerHTML = '<div id="tmore" class="note">Loading…</div>';
  list.classList.toggle('showraw', /** @type {HTMLInputElement} */ (byId('traw')).checked);
  const s = transcriptState = {
    rows: [], total: 0, loading: false, view: shownView(), full: new Map(),
    // A row on screen gets its text; the marker at the end, the next page.
    seen: new IntersectionObserver((xs) => { for (const x of xs) if (x.isIntersecting) loadRowText(s, Number(/** @type {HTMLElement} */ (x.target).dataset.i)); }, { root: list }),
    more: new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting)) loadRows(s); }, { root: list, rootMargin: '400px' }),
  };
  s.more.observe(byId('tmore'));
  wireTranscript();
  loadRows(s);
}
/** @param {boolean} show */
function setTranscriptHash(show) { transcriptShown = show; location.hash = hashFor(names(viewRoot)); }
/** @param {string} [more] */
const transcriptUrl = (more = '') => '/transcript?' + [shownView(), more].filter(Boolean).join('&');
// The next page of rows, appended. `follow`: the list was scrolled to its end, so it stays there.
/**
 * @param {TranscriptState} s
 * @param {boolean} [follow]
 */
async function loadRows(s, follow) {
  if (s.loading) return;
  s.loading = true;
  /** @type {{ total: number, rows: TimelineRow[] } | null} */
  let page = null;
  try { const r = await fetch(transcriptUrl('from=' + s.rows.length + '&limit=' + TRANSCRIPT_PAGE)); if (r.ok) page = await r.json(); } catch {}
  s.loading = false;
  if (s !== transcriptState) return;
  const list = byId('tlist'), marker = byId('tmore');
  if (!page) { marker.textContent = 'Could not reach the live server.'; return; }
  s.total = page.total;
  for (const row of page.rows) {
    s.rows.push(row);
    const el = document.createElement('div');
    el.className = 'trow k-' + row.kind + (row.error ? ' err' : '');
    el.dataset.i = String(row.i);
    el.innerHTML = rowHead(row) + '<div class="tbody"></div>';
    list.insertBefore(el, marker);
    if (row.kind !== 'raw' || list.classList.contains('showraw')) s.seen.observe(el);
  }
  marker.textContent = s.rows.length < s.total ? 'Loading…' : '';
  byId('tnote').textContent = s.total + ' rows';
  if (follow) list.scrollTop = list.scrollHeight;
  // Still room on screen: the marker stays in view and observers don't fire again for it.
  if (s.rows.length < s.total && marker.getBoundingClientRect().top < list.getBoundingClientRect().bottom + 400) loadRows(s, follow);
}
// The live page got a new model: rows the transcript gained since are appended, if the list has them all.
function refreshTranscript() {
  const s = transcriptState;
  if (!s || byId('tdlg').hidden || s.rows.length < s.total) return;
  const list = byId('tlist');
  loadRows(s, list.scrollTop + list.clientHeight >= list.scrollHeight - 8);
}
/** @param {TimelineRow} row */
function rowHead(row) {
  const node = row.key ? nodeFor(row.key) : null;
  return '<div class="thead"><span class="kind">' + KIND_LABELS[row.kind] + '</span><span class="m">#' + (row.i + 1) + (row.time ? ' · ' + clock(row.time) : '') + '</span>'
    + (node ? '<a class="chip" data-key="' + esc(row.key) + '" style="--c:hsl(' + node.hue + ' 62% 46%)" title="' + esc(path(node).slice(1).map((n) => n.name).join(' › ')) + '">' + esc(node.name) + '</a>' : '')
    + (row.answers != null ? '<a class="m" data-goto="' + row.answers + '">answers #' + (row.answers + 1) + '</a>' : '')
    + (row.agent ? '<a class="m" data-agent="' + esc(row.agent) + '">its transcript</a>' : '')
    + '<span class="v">' + (row.key ? '' : '≈') + fmt(row.tokens) + '</span></div>'
    + '<div class="s">' + esc(row.summary || '(empty)') + '</div>';
}
// The node of the current tree whose tile has content `key`.
/**
 * @param {string} key
 * @returns {PageNode | null}
 */
function nodeFor(key) {
  /** @param {PageNode} n @returns {PageNode | null} */
  const find = (n) => (n.content === key ? n : n.children?.reduce((/** @type {PageNode | null} */ hit, c) => hit ?? find(c), null) ?? null);
  return tree ? find(tree) : null;
}
// A row's text, fetched once; a long one is cut until "show all".
/**
 * @param {TranscriptState} s
 * @param {number} i
 */
async function loadRowText(s, i) {
  if (s.full.has(i)) return;
  /** @type {ContentItem | null} */
  let item = null;
  s.full.set(i, /** @type {any} */ (null)); // asked for
  try { const r = await fetch(transcriptUrl('entry=' + i)); if (r.ok) item = await r.json(); } catch {}
  if (s !== transcriptState) return;
  if (!item) { s.full.delete(i); return; }
  s.full.set(i, item);
  const body = byId('tlist').querySelector('.trow[data-i="' + i + '"] .tbody');
  if (body) body.innerHTML = item.sections.map((x) => (x.input
    ? '<div class="kv">' + (Object.entries(x.input).map(([k, v]) => '<code>' + esc(k) + '</code>' + cutText(typeof v === 'string' ? v : JSON.stringify(v, null, 2))).join('') || '<code>(no arguments)</code><span></span>') + '</div>'
    : cutText(x.text ?? '') + (x.cut ? '<p class="note">… ' + x.cut + ' more characters not shown.</p>' : ''))).join('');
}
/** @param {string} text */
function cutText(text) {
  if (text.length <= TRANSCRIPT_CUT) return '<pre>' + esc(text) + '</pre>';
  return '<pre>' + esc(text.slice(0, TRANSCRIPT_CUT)) + '<span class="rest" hidden>' + esc(text.slice(TRANSCRIPT_CUT)) + '</span></pre>'
    + '<button class="btn" data-all>show all (' + fmt(text.length) + ' characters)</button>';
}
// The dialog's controls, wired once.
let transcriptWired = false;
function wireTranscript() {
  if (transcriptWired) return;
  transcriptWired = true;
  byId('tclose').onclick = () => setTranscriptHash(false);
  byId('tdlg').addEventListener('mousedown', (e) => { if (e.target === byId('tdlg')) setTranscriptHash(false); });
  const raw = /** @type {HTMLInputElement} */ (byId('traw'));
  raw.checked = store('raw') === '1';
  raw.onchange = () => {
    store('raw', raw.checked ? '1' : '0');
    const list = byId('tlist');
    list.classList.toggle('showraw', raw.checked);
    if (raw.checked && transcriptState) for (const el of /** @type {NodeListOf<HTMLElement>} */ (list.querySelectorAll('.trow.k-raw'))) transcriptState.seen.observe(el);
  };
  byId('tlist').addEventListener('click', (e) => {
    /** @param {string} sel */
    const at = (sel) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest(sel));
    const all = at('[data-all]');
    if (all) { /** @type {HTMLElement} */ (all.previousElementSibling?.querySelector('.rest')).hidden = false; all.remove(); return; }
    const chip = at('[data-key]'), node = chip && nodeFor(/** @type {string} */ (chip.dataset.key));
    if (node) { transcriptShown = false; const target = node.children ? node : node.parent; if (target) go(target); if (hasDetail(node)) openNode(node); return; }
    const to = at('[data-goto]');
    if (to) { byId('tlist').querySelector('.trow[data-i="' + to.dataset.goto + '"]')?.scrollIntoView({ block: 'center' }); return; }
    const agent = at('[data-agent]');
    if (agent) location.hash = '#' + viewValue(shownSession, agent.dataset.agent ?? null) + '&transcript=1';
  });
}
