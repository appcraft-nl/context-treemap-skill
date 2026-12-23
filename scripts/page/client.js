// The treemap page: the view shown, interaction, the sidebar, the URL hash and the live stream. page() (lib/page.ts)
// inlines it last, after a prelude that defines DATA, LIVE and BUILD and every export of lib/shared.ts (fmt, estTok,
// rowSize, …), and after the other scripts of page/; it runs the page.
// The view the page shows, set from the URL hash (applyHash): a session by ID, and optionally one of its subagents.
/** @type {string | null} */
let shownSession = null;
/** @type {string | null} */
let shownAgent = null;
/** @type {EventSource | null} */
let events = null; // the shown view's stream (see connect)
let paused = false; // hidden long enough to close it (see the end)
let stopped = false; // its server is gone (see connect)

// ---------- interaction ----------
const tip = byId('tip');
/** @param {MouseEvent} e */
function leafAt(e) {
  const dpr = window.devicePixelRatio || 1, b = canvas.getBoundingClientRect();
  const x = (e.clientX - b.left) * dpr, y = (e.clientY - b.top) * dpr;
  return leaves.find((l) => x >= l.x && x < l.x + l.w && y >= l.y && y < l.y + l.h);
}
/**
 * @param {PageNode} n
 * @returns {PageNode[]}
 */
function path(n) { const p = []; for (let c = /** @type {PageNode | undefined} */ (n); c; c = c.parent) p.unshift(c); return p; }
// The child of the current view that contains the leaf, if it can be zoomed into.
/**
 * @param {Leaf | undefined} lf
 * @returns {PageNode | null}
 */
function zoomTarget(lf) {
  if (!lf) return null;
  const p = path(lf.node), next = p[p.indexOf(viewRoot) + 1];
  return next?.children ? next : null;
}
// A node opens the details its ref names, or on the live page the content the server holds for it (which comes first).
/**
 * @param {string | null | undefined} ref
 * @returns {Detail | undefined}
 */
const detailOf = (ref) => (ref ? DATA.details[ref] : undefined);
/**
 * @param {NodeBase | null | undefined} n
 * @returns {n is NodeBase}
 */
const hasDetail = (n) => !!((LIVE && n?.content) || detailOf(n?.ref));
// A click zooms one level towards the leaf; a leaf that can't zoom further opens its details, if it has any.
/** @param {Leaf | undefined} lf */
const clickTarget = (lf) => zoomTarget(lf) ?? (lf && hasDetail(lf.node) ? lf.node : null);
/** @param {NodeBase} n */
const openNode = (n) => (LIVE && n.content ? openContent(n.content, n.full || n.name, n.ref) : openDetail(n.ref));
canvas.addEventListener('mousemove', (e) => {
  const lf = leafAt(e);
  drawHover(clickTarget(lf));
  if (!lf) { tip.style.display = 'none'; return; }
  const n = lf.node, total = tree.value;
  const trail = path(n).slice(1).map((c) => c.name).join(' › ');
  const note = path(n).map((c) => c.note).filter(Boolean)[0];
  const callInfo = n.calls ? '<br>' + n.calls + ' calls · results ≈' + fmt(n.result) + ' · inputs ≈' + fmt(n.input)
    + ' · largest call ≈' + fmt(n.max) : '';
  tip.innerHTML = '<b>' + esc(n.full || n.name) + '</b>' + (n.calls ? '≈' : '') + fmt(n.value) + ' tokens · ' + (100 * n.value / total).toFixed(1) + '% of view' + callInfo
    + '<br><span>' + esc(trail) + '</span>' + (note ? '<br><span>' + esc(note) + '</span>' : '')
    + (!zoomTarget(lf) && hasDetail(n) ? '<br><span>' + (LIVE && n.content ? 'Click to see what it holds' : 'Click for details') + '</span>' : '');
  tip.style.display = 'block';
  tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px';
  tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 8) + 'px';
});
canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; drawHover(null); });
canvas.addEventListener('click', (e) => {
  const lf = leafAt(e), target = zoomTarget(lf);
  if (target) go(target);
  const n = target ?? lf?.node;
  if (hasDetail(n)) openNode(n); // zooming into a server or a start category shows it too
});
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); if (viewRoot.parent) go(viewRoot.parent); });
addEventListener('keydown', (e) => {
  if (!byId('tdlg').hidden) return transcriptKey(e);
  // T opens the transcript; S opens the session picker. Leave typing and browser shortcuts alone.
  if (LIVE && !e.metaKey && !e.ctrlKey && !e.altKey
    && !(/** @type {Element} */ (e.target).closest?.('input:not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable]'))) {
    if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      return dlgEl.hidden ? setTranscriptHash(true) : openContentTranscript();
    }
    if ((e.key === 's' || e.key === 'S') && dlgEl.hidden) {
      const picker = /** @type {HTMLSelectElement} */ (byId('agent'));
      if (!picker.hidden) {
        e.preventDefault();
        picker.focus();
        try { picker.showPicker?.(); } catch {} // older browsers still allow keyboard selection after focus
        return;
      }
    }
  }
  if (!dlgEl.hidden) return dialogKey(e);
  if (e.key !== 'Escape') return;
  // A live update may have dropped the open entry, hiding the panel: then Esc zooms out instead.
  if (view || detailOf(openRef)) openDetail(null); else if (viewRoot.parent) go(viewRoot.parent);
});
// The zoom path starts with the session and ancestor agents when viewing a subagent.
function crumbs() {
  const el = byId('crumbs'); el.innerHTML = '';
  if (!viewRoot.parent && !shownAgent) return;
  const chain = agentChain(shownAgent), session = sessionOption(shownSession);
  const sessionText = session ? sessionName(session) : 'session';
  const rootName = shownAgent ? chain.at(-1)?.name ?? 'subagent' : shownSession ? sessionText : null;
  /**
   * @param {string} text
   * @param {string} title
   * @param {() => void} open
   */
  const link = (text, title, open) => { const a = document.createElement('a'); a.textContent = text; a.title = title; a.onclick = open; el.append(a, ' › '); };
  if (shownAgent && shownSession) link(sessionText, 'Session', () => showView(shownSession, null));
  if (shownAgent) for (const a of chain.slice(0, -1)) link(a.name, a.description, () => showAgent(a.id));
  path(viewRoot).forEach((n, i, a) => {
    const s = document.createElement(i < a.length - 1 ? 'a' : 'span');
    s.textContent = (i === 0 && rootName ? rootName : n.name) + ' (' + fmt(n.value) + ')';
    if (i < a.length - 1) s.onclick = () => go(n);
    el.append(s); if (i < a.length - 1) el.append(' › ');
  });
}

// ---------- header and sidebar ----------
function panels() {
  const heading = document.querySelector('header h1');
  if (heading) heading.textContent = DATA.project || 'Context treemap';
  document.title = DATA.project ? DATA.project + ' · Context treemap' : 'Context treemap';
  // A static page has no live indicator, whose hover says whether the figures are exact and as of when: the header does.
  byId('stat').innerHTML = /** @type {string[]} */ ([...(LIVE ? [] : [DATA.asOf]), ...DATA.header].filter(Boolean))
    .map((h) => (DATA.headerNotes?.[h] ? '<span title="' + esc(DATA.headerNotes[h]) + '">' + esc(h) + '</span>' : esc(h))).join(' · ');
  byId('live').title = DATA.asOf;
  contextBar();
  const side = byId('side'), scroll = side.scrollTop;
  byId('sections').innerHTML = DATA.sidebar.map((s) => {
    const mx = Math.max(...s.rows.map((r) => r.value));
    return (s.title ? '<h2>' + esc(s.title) + '</h2>' : '') + (s.note ? '<p class="note">' + esc(s.note) + '</p>' : '')
      + s.rows.map((r) => row(r, mx, s.hue, { attrs: s.copyOfNodes ? ' data-cat="' + esc(r.name) + '"' : agentAttr(r.agent) || refAttr(r.ref), off: s.off })).join('');
  }).join('');
  side.scrollTop = scroll;
  agentPicker();
}
// The whole window as one bar: the categories in context, largest first and in their treemap colors, then the free
// space left empty and the autocompact buffer hatched like the rows not in context. Deferred categories take no room.
function contextBar() {
  const nodes = DATA.nodes;
  const inContext = nodes.filter((n) => !n.deferred && !n.empty && n.value > 0); // in treemap order, for hueFor
  const used = [...inContext].sort((a, b) => b.value - a.value);
  /** @param {string} name */
  const empty = (name) => nodes.find((n) => n.name === name && n.value > 0);
  const free = empty('Free space'), buffer = empty('Autocompact buffer');
  const usedTotal = used.reduce((s, n) => s + n.value, 0), total = usedTotal + (free?.value ?? 0) + (buffer?.value ?? 0);
  const el = byId('ctxbar');
  const unknownWindow = DATA.provider === 'codex' && DATA.windowSize == null;
  if (!total) { el.innerHTML = DATA.provider === 'codex' ? '<div class="cap"><span>Recorded context</span><span>' + esc(DATA.usage) + '</span></div>' : ''; return; }
  /**
   * @param {{ name: string, value: number } | undefined} n
   * @param {string} cls
   * @param {string} [hue]
   */
  const seg = (n, cls, hue) => n && n.value > 0 ? '<i' + (cls ? ' class="' + cls + '"' : '') + ' style="--w:' + n.value
    + (hue != null ? ';--c:' + hue : '') + '" title="' + esc(n.name + ': ' + fmt(n.value) + (unknownWindow ? '' : ' (' + (100 * n.value / total).toFixed(1) + '%)')) + '"></i>' : '';
  const usage = DATA.usage ?? fmt(usedTotal) + ' / ' + fmt(total) + ' (' + Math.round(100 * usedTotal / total) + '%)';
  el.innerHTML = '<div class="cap"><span>' + (unknownWindow ? 'Recorded context' : 'Context window') + '</span><span>' + esc(usage) + '</span></div>'
    + '<div class="segs">' + used.map((n) => seg(n, '', 'hsl(' + hueFor(n.name, inContext.indexOf(n)) + ' 62% 46%)')).join('')
    + seg(free, 'free') + seg(buffer, 'off', BUFFER_COLOR) + '</div>';
}
/** @param {string | undefined} ref */
const refAttr = (ref) => (detailOf(ref) ? ' data-ref="' + esc(ref) + '"' : '');
// A sidebar row `r` (see rowSize): name, size and a bar scaled to the section's largest value `mx`. An `off` row is
// not tokens in context: dimmed, with an outlined, hatched bar. `attrs` go on the row's element.
/**
 * @param {number} value
 * @param {number} mx
 * @param {number | undefined} hue
 */
const bar = (value, mx, hue) => '<div class="bar"><i style="width:' + (mx > 0 ? 100 * value / mx : 0) + '%;--c:hsl(' + hue + ' 60% 55%)"></i></div>';
/**
 * @param {Row} r
 * @param {number} mx
 * @param {number | undefined} hue
 * @param {{ attrs?: string, off?: boolean }} [opts]
 */
const row = (r, mx, hue, { attrs = '', off = false } = {}) => '<div class="row' + (off ? ' off' : '') + '"' + attrs
  + '><span class="n" title="' + esc(rowTitle(r)) + '">' + esc(r.name) + '</span><span class="v">' + esc(rowSize(r)) + '</span>' + bar(r.value, mx, hue) + '</div>';

// ---------- details: what a tool, MCP server or skill is made of ----------
/** @type {string | null | undefined} */
let openRef = null;
/** @param {unknown} v */
const est = (v) => estTok(typeof v === 'string' ? v : JSON.stringify(v) ?? '');
/** @param {string | null | undefined} ref */
function openDetail(ref) {
  if (view && !dlgEl.hidden) closeDialog();
  openRef = ref; view = null; renderDetail();
  if (ref) byId('side').scrollTop = 0;
}
function renderDetail() {
  if (view) return renderContent(view);
  const el = byId('detail'), d = detailOf(openRef);
  if (!d) { el.innerHTML = ''; return; }
  const head = '<button class="close" title="Close (Esc)">×</button><h3>' + esc(d.name) + '</h3>';
  el.innerHTML = head + (d.kind === 'skill' ? skillDetail(d) : d.kind === 'server' ? serverDetail(d) : toolDetail(d));
}
/** @param {ServerDetail} d */
function serverDetail(d) {
  const tools = d.tools.flatMap((t) => { const x = detailOf('tool:' + t); return x?.kind === 'tool' ? [x] : []; });
  const prefix = 'mcp__' + d.id + '__';
  const codexNamespace = DATA.provider === 'codex' && tools.length > 0 && !tools.some((t) => t.name.startsWith(prefix));
  /** @param {string} name */
  const shortName = (name) => DATA.provider !== 'codex' || name.startsWith(prefix) ? name.slice(prefix.length)
    : name.startsWith(d.id + '.') ? name.slice(d.id.length + 1) : name;
  return '<p class="note">' + (codexNamespace ? 'Tool namespace' : 'MCP server') + (d.id !== d.name && !codexNamespace ? ' · tools named mcp__' + esc(d.id) + '__…' : '') + '</p>'
    + (d.instructions != null
      ? '<h4>Instructions · ≈' + fmt(d.tokens) + ' tokens</h4><p class="text">' + esc(d.instructions || '(empty)') + '</p>'
      : '<p class="note">' + (DATA.provider === 'codex' ? 'No recorded instructions.' : 'No server instructions.') + '</p>')
    + (tools.length ? '<h4>Tools · ' + tools.length + '</h4>' + tools.map((t) =>
      '<div class="prop"' + refAttr('tool:' + t.name) + '><code class="link">' + esc(shortName(t.name)) + '</code><span>'
      + (t.deferred ? (t.loaded ? 'loaded' : 'deferred') : '≈' + fmt(t.tokens)) + '</span></div>').join('') : '');
}
/** @param {ToolDetail} d */
function toolDetail(d) {
  const props = Object.entries(d.schema?.properties ?? {}), required = new Set(d.schema?.required ?? []);
  const server = d.server === 'built-in' ? 'Built-in tool' : 'Tool of <span class="link"' + refAttr('server:' + d.server) + '>' + esc(serverLabel(d.server)) + '</span>';
  const state = !d.deferred ? ' · ≈' + fmt(d.tokens) + ' tokens in all'
    : d.loaded ? '; the transcript does not record its schema'
    : ' · deferred: only its name' + (d.description ? ' and this line are' : ' is') + ' in context; the transcript does not record its schema';
  return '<p class="note">' + server + (d.surfaced ? ' · surfaced during the session' : '') + (d.loaded ? ' · loaded this session' : '') + state + '</p>'
    + (d.description ? '<h4>Description' + (d.deferred ? '' : ' · ≈' + fmt(est(d.description))) + '</h4><p class="text">' + esc(d.description) + '</p>' : '')
    + (d.schema ? '<h4>Input schema · ≈' + fmt(est(d.schema)) + '</h4>'
      + props.map(([k, v]) => '<div class="prop"><code>' + esc(k) + (required.has(k) ? '' : '?') + ': ' + esc(v.type ?? (v.anyOf ? 'anyOf' : v.enum ? 'enum' : '…'))
        + '</code><span>≈' + fmt(est(v)) + '</span></div>').join('')
      + '<details><summary>JSON</summary><pre class="json">' + esc(JSON.stringify(d.schema, null, 2)) + '</pre></details>' : '');
}
// A link that opens a local file or folder in the editor (DATA.editor is its URL scheme, e.g. vscode://file/<path>).
/** @param {string} p */
const editorUrl = (p) => DATA.editor + '://file' + encodeURI(('/' + p.replace(/\\/g, '/')).replace(/^\/+/, '/')).replace(/[?#]/g, encodeURIComponent);
/**
 * @param {string} dir
 * @param {string} file
 */
const inDir = (dir, file) => dir + (dir.includes('\\') && !dir.includes('/') ? '\\' : '/') + file;
/** @param {SkillDetail} d */
function skillDetail(d) {
  /**
   * @param {string} p
   * @param {string} text
   */
  const open = (p, text) => (DATA.editor ? '<a class="btn" href="' + esc(editorUrl(p)) + '">' + text + '</a>' : '');
  const fm = Object.entries(d.frontmatter ?? {}), files = d.files ?? [];
  const description = d.description || d.listing, dir = d.dir, more = parseInt(String(d.fileCount)) - files.length;
  return '<p class="note">Skill' + (d.alias ? ' (' + esc(d.alias) + ')' : '') + (d.source ? ' · ' + esc(d.source) : '')
      + (d.tokens ? ' · ≈' + fmt(d.tokens) + (DATA.provider === 'codex' ? ' tokens in the recorded listing' : ' tokens in the listing of every session') : '') + '</p>'
    + (description ? '<h4>Description</h4><p class="text">' + esc(description) + '</p>'
      + (!d.description && /…$/.test(description) ? '<p class="note">Cut short in the listing.</p>' : '') : '')
    + (d.skillTokens ? '<h4>When it fires</h4><p class="note">SKILL.md adds ≈' + fmt(d.skillTokens) + ' tokens; other files only when read.</p>' : '')
    + (fm.length ? '<h4>Frontmatter</h4>' + fm.map(([k, v]) => '<div class="kv"><code>' + esc(k) + '</code>' + esc(v) + '</div>').join('') : '')
    + (dir
      ? '<h4>Folder</h4><p class="path"><code>' + esc(dir) + '</code></p><p class="actions">' + open(inDir(dir, 'SKILL.md'), 'Open SKILL.md')
        + open(dir, 'Open folder') + '<button class="btn" data-copy="' + esc(dir) + '">Copy path</button></p>'
        + (DATA.editor ? '' : '<p class="note">Run with --editor (vscode, cursor, …) or set $VISUAL for links that open it.</p>')
        + (files.length ? '<h4>Files · ' + d.fileCount + '</h4>' + files.map((f) => '<div class="prop"><code>'
          + (DATA.editor ? '<a href="' + esc(editorUrl(inDir(dir, f.path))) + '">' + esc(f.path) + '</a>' : esc(f.path))
          + '</code><span>≈' + fmt(Math.ceil(f.size / 4)) + '</span></div>').join('')
          + (more > 0 ? '<p class="note">and ' + more + (String(d.fileCount).endsWith('+') ? '+' : '') + ' more</p>' : '') : '')
      : '<p class="note">' + (DATA.provider === 'codex' ? 'No local skill folder was found.' : 'No local folder: built into Claude Code, a claude.ai skill, provided by an MCP server, or installed where this page does not look.') + '</p>');
}
// A sidebar category acts like a click on its tile: zoom into it (showing the hidden kind first), else open its details.
/** @param {string} name */
function openCategory(name) {
  const src = DATA.nodes.find((n) => n.name === name);
  if (!src) return;
  for (const [id, hidden] of /** @type {[string, boolean][]} */ ([['deferred', src.deferred], ['free', src.empty]])) {
    const box = /** @type {HTMLInputElement} */ (byId(id));
    if (hidden && !box.checked) { box.checked = true; retoggle(); }
  }
  const node = tree.children?.find((c) => c.name === name);
  if (node?.children) go(node);
  if (src && hasDetail(src)) openNode(src);
}
byId('side').addEventListener('click', (e) => {
  /** @param {string} selector */
  const at = (selector) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest(selector));
  if (at('.close')) return openDetail(null);
  const copy = at('[data-copy]');
  if (copy) { // the clipboard API needs a secure context; else select the path for a manual copy
    const select = () => {
      const path = /** @type {Element} */ (copy.closest('#detail')).querySelector('.path code');
      /** @type {Selection} */ (getSelection()).selectAllChildren(/** @type {Element} */ (path));
    };
    if (navigator.clipboard) navigator.clipboard.writeText(/** @type {string} */ (copy.dataset.copy)).then(() => { copy.textContent = 'Copied'; }, select); else select();
    return;
  }
  if (at('[data-dialog]')) return view && openDialog(view);
  const item = at('[data-item]');
  if (item) return view && openDialog(view, Number(item.dataset.item));
  const cat = at('[data-cat]');
  if (cat) return openCategory(/** @type {string} */ (cat.dataset.cat));
  const agent = at('[data-agent]');
  if (agent) return showAgent(agent.dataset.agent ?? null);
  const r = at('[data-ref]');
  if (r) openDetail(r.dataset.ref);
});
// ---------- the sidebar's width: drag the grip, double-click it to reset; kept across reloads ----------
const grip = byId('grip');
/** @type {ReturnType<typeof setTimeout> | undefined} */
let rt;
/** @param {number} ms */
const scheduleRender = (ms) => { clearTimeout(rt); rt = setTimeout(render, ms); };
/** @param {number | null} w */
const setSide = (w) => {
  if (w == null) { document.body.style.removeProperty('--side'); return; }
  document.body.style.setProperty('--side', Math.round(Math.max(200, Math.min(w, innerWidth - 240))) + 'px');
};
{ const w = parseFloat(store('side') ?? ''); if (w) setSide(w); }
grip.addEventListener('pointerdown', (e) => {
  e.preventDefault(); grip.setPointerCapture(e.pointerId);
  grip.classList.add('drag'); document.body.classList.add('resizing');
});
grip.addEventListener('pointermove', (e) => {
  if (!grip.hasPointerCapture(e.pointerId)) return;
  setSide(e.clientX - byId('side').getBoundingClientRect().left);
  scheduleRender(30);
});
const endDrag = () => { grip.classList.remove('drag'); document.body.classList.remove('resizing'); store('side', byId('side').offsetWidth); };
grip.addEventListener('lostpointercapture', endDrag);
grip.addEventListener('dblclick', () => {
  setSide(null); store('side', null); scheduleRender(30);
});

panels();
renderDetail();

// ---------- browser history: the URL hash holds the zoom path ----------
// (location.hash rather than pushState, so back/forward and deep links also work on file:// pages)
/** @param {PageNode} n */
const names = (n) => path(n).slice(1).map((c) => c.name);
/** @typedef {{ kind: 'content', key: string, item: number | null, source: number | null } | { kind: 'transcript', entry: number | null, query: string }} DialogSelection */
/** @param {URLSearchParams} [params] @returns {DialogSelection | null} */
function dialogFromHash(params = new URLSearchParams(location.hash.slice(1))) {
  if (!LIVE) return null;
  if (params.get('transcript') === '1') {
    const query = params.get('q') ?? '';
    return { kind: 'transcript', entry: indexParam(params.get('entry')), query: query.trim() ? query : '' };
  }
  const key = params.get('content');
  return key ? { kind: 'content', key, item: indexParam(params.get('item')), source: indexParam(params.get('source')) } : null;
}
/** @param {string[]} p @param {DialogSelection | null} [dialog] @param {string} [view] */
function hashFor(p, dialog = dialogFromHash(), view = shownView()) {
  const q = new URLSearchParams(view);
  if (p.length) q.set('path', p.join('>'));
  if (dialog?.kind === 'content') {
    q.set('content', dialog.key);
    if (dialog.item != null) q.set('item', String(dialog.item));
    if (dialog.source != null) q.set('source', String(dialog.source));
  } else if (dialog?.kind === 'transcript') {
    q.set('transcript', '1');
    if (dialog.entry != null) q.set('entry', String(dialog.entry));
    if (dialog.query) q.set('q', dialog.query);
  }
  return '#' + q;
}
// Opening or switching dialogs adds a history entry; selection and search changes replace it.
/** @param {DialogSelection | null} dialog @param {boolean} [replace] @param {string[]} [zoom] */
function setDialogHash(dialog, replace = false, zoom = hashPath()) {
  const hash = hashFor(zoom, dialog);
  if ((location.hash || '#') === hash) return;
  if (replace) history.replaceState(null, '', hash); else location.hash = hash;
}
/**
 * @param {string[]} p
 * @returns {PageNode}
 */
function resolve(p) { // deepest node along the named path that still exists
  let n = tree;
  for (const name of p) { const c = n.children?.find((k) => k.name === name && k.children); if (!c) break; n = c; }
  return n;
}
// DATA is not yet the shown view's model: its stream has not sent it. Meanwhile the treemap and sidebar are empty, so
// nothing of the previous view can be clicked, and the URL keeps the zoom path for when the model arrives.
let pending = false;
const hashPath = () => (new URLSearchParams(location.hash.slice(1)).get('path') || '').split('>').filter(Boolean);
/** @param {PageNode} node */
function go(node) { location.hash = hashFor(names(node)); } // the hashchange handler applies it
function applyHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const session = LIVE ? q.get('session') || DATA.currentSession || null : null, agent = LIVE ? q.get('agent') || null : null;
  if (session && !q.get('session')) { q.set('session', session); location.replace('#' + q); }
  const switched = session !== shownSession || agent !== shownAgent;
  if (switched) { // another view: its own model comes over its own stream
    shownSession = session; shownAgent = agent; pending ||= DATA.session !== session || DATA.agent !== agent;
    view = null; openRef = null; dlgEl.hidden = true; renderDetail(); agentPicker();
    if (pending) { DATA = { ...DATA, nodes: [], sidebar: [] }; tree = buildTree(); panels(); }
  }
  if (switched || !events) connect();
  tree ??= buildTree();
  viewRoot = resolve(hashPath());
  render();
  if (LIVE) { const dialog = dialogFromHash(q); syncContent(dialog); syncTranscript(dialog); }
}
addEventListener('hashchange', applyHash);
// Toggles and new models change the tree but not the place: keep the zoom path, without a new history entry.
const retoggle = () => {
  tree = buildTree(); viewRoot = resolve(hashPath()); render();
  if (pending) return;
  const h = hashFor(names(viewRoot));
  if ((location.hash || '#') !== h) location.replace(h);
};
for (const id of ['deferred', 'free']) byId(id).onchange = retoggle;
byId('tbtn').hidden = !LIVE;
wireTranscript();
byId('tbtn').onclick = () => setTranscriptHash(true);
/** @type {HTMLSelectElement} */ (byId('agent')).onchange = (e) => { location.hash = '#' + /** @type {HTMLSelectElement} */ (e.target).value; }; // its view (viewValue)
addEventListener('resize', () => scheduleRender(80));
applyHash();

// ---------- live updates: the server pushes the whole model on every change; the zoom path stays ----------
// One stream at a time, for the view shown: the session's, an earlier session's (/events?session=) or a subagent's
// (&agent=). A view the server no longer knows answers 404, which closes the stream: the page goes back to the session.
// An earlier session's model changes only with the picker: its indicator says it is not live.
// The indicator: 'live' (green), 'not live' (an earlier session), 'reconnecting', 'paused' (hidden; see below) or
// 'stopped' (the server is gone, and a page can't start one).
/** @param {'live' | 'reconnecting' | 'paused' | 'stopped'} state */
function liveIndicator(state) {
  const live = byId('live'), label = /** @type {HTMLElement} */ (live.querySelector('span'));
  live.hidden = false;
  const historical = !!shownSession && !sessionOption(shownSession)?.open;
  live.classList.toggle('on', state === 'live' && !historical);
  label.textContent = state === 'live' && historical ? 'not live' : state === 'stopped' ? 'stopped: run /context-treemap again' : state;
}
// How long a dropped stream retries before the page asks whether the server is still there: a server that hands over
// to a new one (see handOver in server.ts) is back within a few seconds. A run that replaces the server (other
// arguments, --fresh) stops the old one before the new one listens, which may first run `claude -p /context` (10–60s):
// a server that doesn't answer gets START_MS more before the page gives up on it.
const RETRY_MS = 5e3, START_MS = 120e3;
function connect() {
  if (!LIVE) return;
  events?.close(); events = null; stopped = false;
  if (paused) return; // the page connects when it is shown again
  const live = byId('live');
  const stream = events = new EventSource('/events' + (shownView() && '?' + shownView()));
  // Remove and re-add the class (with a reflow in between) so the animation starts over on every update.
  const blink = () => { live.classList.remove('blink'); void live.offsetWidth; live.classList.add('blink'); };
  const { details: _, ...model } = DATA;
  let last = pending ? '' : JSON.stringify(model); // the model without its details, as the server sends it
  stream.onopen = () => liveIndicator('live');
  stream.onerror = () => {
    liveIndicator('reconnecting');
    if (stream.readyState === EventSource.CLOSED && (shownSession !== DATA.currentSession || shownAgent)) return showView(DATA.currentSession ?? null, null);
    // Still not back: if the server doesn't answer /alive either (unlike /ping, it doesn't keep the server running), it
    // stopped (it may have while the page was frozen in the background), or a new one is starting. Still no answer
    // START_MS later: the page stops trying.
    const back = () => stream.readyState === EventSource.OPEN || events !== stream;
    /** @param {boolean} last */
    const check = async (last) => {
      if (back() || await fetchText('/alive') != null || back()) return;
      if (!last) return void setTimeout(() => check(true), START_MS);
      stream.close(); events = null; stopped = true;
      liveIndicator('stopped');
    };
    setTimeout(() => check(false), RETRY_MS);
  };
  stream.addEventListener('build', (e) => { if (JSON.parse(e.data) !== BUILD) location.reload(); });
  stream.addEventListener('details', (e) => {
    const details = JSON.parse(e.data);
    if (JSON.stringify(details) === JSON.stringify(DATA.details)) return;
    DATA.details = details;
    panels(); renderDetail();
  });
  stream.onmessage = (e) => {
    if (e.data === last) return;
    last = e.data; DATA = { ...JSON.parse(e.data), details: DATA.details };
    tip.style.display = 'none';
    const followed = DATA.session !== shownSession;
    if (followed) shownSession = DATA.session;
    pending = false;
    liveIndicator('live');
    panels(); retoggle(); blink(); refreshContent(); refreshTranscript();
    syncContent(dialogFromHash());
    if (followed) connect(); // subsequent reconnects use the successor session ID after /clear
  };
}

// ---------- a hidden page lets go of its stream ----------
// A browser opens at most 6 connections to a host, and every open page's stream holds one: with a few pages open, the
// requests of the page in use (a transcript entry, a tile's items) would wait behind the others' streams. A page hidden
// for HIDE_MS closes its stream and pings every PING_MS instead, so the server knows a page is still open (it stops
// 10 minutes after the last one goes; a hidden page's timers run about once a minute). Shown again, it connects, and
// the server sends it the current model.
const HIDE_MS = 30e3, PING_MS = 3 * 60e3;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let hiding;
/** @type {ReturnType<typeof setInterval> | undefined} */
let pinging;
const ping = () => { fetchText('/ping'); };
if (LIVE) document.addEventListener('visibilitychange', () => {
  clearTimeout(hiding);
  if (document.hidden && !stopped) hiding = setTimeout(() => {
    paused = true; connect(); liveIndicator('paused');
    ping(); pinging = setInterval(ping, PING_MS);
  }, HIDE_MS);
  else if (paused) { paused = false; clearInterval(pinging); connect(); }
});
