// The transcript view (live page only): every entry of the view shown, top to bottom, in a full-height dialog. Rows
// come from /transcript a page at a time as the list scrolls; a row's text is fetched once it is on screen. Each row
// has a fixed label for its kind and, when a tile counts it, a chip with that tile's name in its hue, which opens it.
// The URL hash carries transcript=1 (applyHash opens and closes it). It is inlined ahead of client.js, which calls it
// as it starts: its state and constants exist by then, and it uses client.js's only once called.
// `rows`: the rows in the list, as the server built them (`version`) for its transcript (`file`); `tree`: the tree their
// chips were drawn from; `asked`: the rows whose text was fetched (or is being).
/**
 * @typedef {{ rows: TimelineRow[], total: number, loading: boolean, view: string, file: string | null, version: number,
 *   tree: PageNode | null, asked: Set<number>, seen: IntersectionObserver, more: IntersectionObserver }} TranscriptState
 */
/** @typedef {{ file: string, version: number, total: number, rows: TimelineRow[] }} TranscriptPage */
/** @type {TranscriptState | null} */
let transcriptState = null;
// Whether the hash asks for the dialog (see applyHash and hashFor).
let transcriptShown = false;
const TRANSCRIPT_PAGE = 200, TRANSCRIPT_CUT = 3000;

// Open or close the dialog as the hash says; another view's transcript starts over, and the same one, shown again,
// catches up with what it gained meanwhile.
/** @param {boolean} show */
function syncTranscript(show) {
  transcriptShown = show;
  const el = byId('tdlg');
  if (!show) { el.hidden = true; return; }
  const fresh = transcriptState?.view !== shownView();
  if (fresh) resetTranscript();
  if (el.hidden) { el.hidden = false; tip.style.display = 'none'; if (!fresh) refreshTranscript(); }
}
function resetTranscript() {
  transcriptState?.seen.disconnect(); transcriptState?.more.disconnect();
  const list = byId('tlist');
  list.innerHTML = '<div id="tmore" class="note">Loading…</div>';
  list.classList.toggle('showraw', /** @type {HTMLInputElement} */ (byId('traw')).checked);
  const s = transcriptState = {
    rows: [], total: 0, loading: false, view: shownView(), file: null, version: 0, tree, asked: new Set(),
    // A row on screen gets its text, once; the marker at the end, the next page.
    seen: new IntersectionObserver((xs) => {
      for (const x of xs) if (x.isIntersecting) { s.seen.unobserve(x.target); loadRowText(s, Number(/** @type {HTMLElement} */ (x.target).dataset.i)); }
    }, { root: list }),
    more: new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting)) loadRows(s); }, { root: list, rootMargin: '400px' }),
  };
  s.more.observe(byId('tmore'));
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
  for (const row of page.rows) {
    s.rows.push(row);
    const el = document.createElement('div');
    el.className = 'trow k-' + row.kind + (row.error ? ' err' : '');
    el.dataset.i = String(row.i);
    el.innerHTML = '<div class="th">' + rowHead(row) + '</div><div class="tbody"></div>';
    list.insertBefore(el, marker);
    if (row.kind !== 'raw' || list.classList.contains('showraw')) s.seen.observe(el);
  }
  marker.textContent = s.rows.length < s.total ? 'Loading…' : '';
  byId('tnote').textContent = s.total + ' rows';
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
// The rows on screen as the server has them now, their heads drawn again.
/** @param {TranscriptState} s */
async function refetchRows(s) {
  for (let from = 0; from < s.rows.length; from += 500) {
    const page = await fetchRows(from, 500);
    if (!page || s !== transcriptState) return;
    for (const row of page.rows) if (row.i < s.rows.length) s.rows[row.i] = row;
  }
  redrawHeads(s);
}
/** @param {TranscriptState} s */
function redrawHeads(s) {
  s.tree = tree;
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (byId('tlist').querySelectorAll('.trow'))) {
    const row = s.rows[Number(el.dataset.i)], head = el.querySelector('.th');
    if (row && head) head.innerHTML = rowHead(row);
  }
}
// The live page got a new model: rows drawn before its tree came get their chips, and rows the transcript gained
// since are appended, if the list has them all.
function refreshTranscript() {
  const s = transcriptState;
  if (!s || !transcriptShown) return;
  if (s.tree !== tree) redrawHeads(s);
  if (s.rows.length < s.total) return;
  const list = byId('tlist');
  loadRows(s, list.scrollTop + list.clientHeight >= list.scrollHeight - 8);
}
/** @param {TimelineRow} row */
function rowHead(row) {
  const node = row.key ? nodeFor(row.key) : null;
  return '<div class="thead"><span class="kind">' + (row.kind === 'compact' ? 'compaction' : row.kind) + '</span><span class="m">#' + (row.i + 1) + (row.time ? ' · ' + clock(row.time) : '') + '</span>'
    + (node ? '<a class="chip" data-key="' + esc(row.key) + '" style="--c:hsl(' + node.hue + ' 62% 46%)" title="' + esc(names(node).join(' › ')) + '">' + esc(node.name) + '</a>' : '')
    + (row.answers != null ? '<a class="m" data-goto="' + row.answers + '">answers #' + (row.answers + 1) + '</a>' : '')
    + (row.agent ? '<a class="m" data-agent="' + esc(row.agent) + '">its transcript</a>' : '')
    + '<span class="v">' + (row.key ? '' : '≈') + fmt(row.tokens) + '</span></div>'
    + '<div class="s">' + esc(row.summary || '(empty)') + '</div>';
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
// A row's text, fetched once; a long one is cut until "show all". A row whose fetch failed is tried again a little
// later, if it is on screen then.
/**
 * @param {TranscriptState} s
 * @param {number} i
 */
async function loadRowText(s, i) {
  if (s.asked.has(i)) return;
  s.asked.add(i);
  /** @type {ContentItem | null} */
  let item = null;
  try { const r = await fetch(transcriptUrl('entry=' + i)); if (r.ok) item = await r.json(); } catch {}
  if (s !== transcriptState) return;
  const row = byId('tlist').querySelector('.trow[data-i="' + i + '"]');
  if (!item) { s.asked.delete(i); setTimeout(() => { if (row && s === transcriptState) s.seen.observe(row); }, 5000); return; }
  const body = row?.querySelector('.tbody');
  if (body) body.innerHTML = item.sections.map((x) => sectionHtml(x, cutText)).join('');
}
/** @param {string} text */
function cutText(text) {
  if (text.length <= TRANSCRIPT_CUT) return '<pre>' + esc(text) + '</pre>';
  // One element, so that it takes one cell of a call's argument grid.
  return '<div><pre>' + esc(text.slice(0, TRANSCRIPT_CUT)) + '<span class="rest" hidden>' + esc(text.slice(TRANSCRIPT_CUT)) + '</span></pre>'
    + '<button class="btn" data-all>show all (' + fmt(text.length) + ' characters)</button></div>';
}
// The dialog's controls; client.js wires them as the page starts.
function wireTranscript() {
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
    if (agent) showAgent(agent.dataset.agent ?? null); // its transcript: the dialog stays open
  });
}
