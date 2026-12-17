// The treemap page. page() in context-treemap.mjs inlines this script after a prelude that defines DATA, LIVE and
// BUILD, and the helpers the page shares with the script: every export of lib/shared.mjs (fmt, estTok, rowSize, …).
// An element of index.html, which has every id the script asks for.
/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** @param {unknown} s */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// The view the page shows, set from the URL hash (applyHash): the current session (shownSession null) or an earlier
// one, and the session itself (shownAgent null) or one of its subagents (see agents.js).
/** @type {string | null} */
let shownSession = null;
/** @type {string | null} */
let shownAgent = null;
/** @type {EventSource | null} */
let events = null; // the shown view's stream (see connect)
/** @type {Record<string, number>} */
const HUES = { 'System prompt':210, 'System tools':190, 'System tools (deferred)':190, 'MCP tools (loaded)':12, 'MCP tools (deferred)':24,
  'MCP server instructions':35, 'Custom agents':280, 'Memory files':130, 'Skills':55, 'Messages':330, 'Free space':0, 'Autocompact buffer':0,
  'Tools loaded this session':18, 'Other at start':250, 'Tool schemas at start':190, 'Deferred tool names':24, 'Agent listing':280,
  'Environment & session':250, 'Compaction summary':300 };
/**
 * @param {string} name
 * @param {number} i
 */
const hueFor = (name, i) => HUES[name] ?? (i * 47) % 360;

// ---------- tree ----------
/** @returns {PageNode} */
function buildTree() {
  const withDeferred = /** @type {HTMLInputElement} */ (byId('deferred')).checked;
  const withFree = /** @type {HTMLInputElement} */ (byId('free')).checked;
  const kids = /** @type {PageNode[]} */ (structuredClone(DATA.nodes)).filter((n) => (withDeferred || !n.deferred) && (withFree || !n.empty));
  /** @type {PageNode} */
  const root = { name: 'context', value: 0, depth: 0, children: kids }; // sumOf sets the value
  /**
   * @param {PageNode} node
   * @returns {number}
   */
  const sumOf = (node) => node.children ? (node.value = node.children.reduce((s, c) => s + sumOf(c), 0)) : node.value;
  sumOf(root);
  (/** @param {PageNode} n */ function prune(n) { if (n.children) { n.children = n.children.filter((c) => c.value > 0); n.children.forEach(prune); } })(root);
  /** @type {PageNode[]} */ (root.children).forEach((c, i) => { c.faded = !!c.deferred; const h = hueFor(c.name, i); (function paint(n, d, hue) { n.hue = hue; n.depth = d; n.children?.forEach((k, j) => { k.parent = n; k.faded = n.faded || k.deferred; paint(k, d + 1, d === 1 && k.children ? hue + ((j % 6) - 2.5) * 16 : hue); }); })(c, 1, h); c.parent = root; });
  return root;
}

// ---------- squarified layout + cushions (van Wijk & van de Wetering, 1999) ----------
const H = 0.75, F = 0.75; // ridge height, height falloff per level
/**
 * @param {number} x1
 * @param {number} x2
 * @param {number} h
 * @param {number[]} s
 */
function addRidge(x1, x2, h, s) { const w = x2 - x1; if (w <= 0) return; s[0] += 4 * h * (x2 + x1) / w; s[1] -= 4 * h / w; }

/**
 * @param {PageNode} node
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {number[]} sx
 * @param {number[]} sy
 * @param {number} height
 * @param {Leaf[]} out
 */
function layout(node, x, y, w, h, sx, sy, height, out) {
  // every node adds a cushion ridge over its rectangle
  sx = sx.slice(); sy = sy.slice();
  if (node.depth > 0) { addRidge(x, x + w, height, sx); addRidge(y, y + h, height, sy); }
  node.rect = [x, y, w, h];
  if (!node.children?.length) { out.push({ node, x, y, w, h, sx, sy }); return; }
  const items = node.children.slice().sort((a, b) => b.value - a.value);
  const total = items.reduce((s, c) => s + c.value, 0);
  const scale = (w * h) / total;
  let rx = x, ry = y, rw = w, rh = h, i = 0;
  while (i < items.length) {
    const side = Math.min(rw, rh);
    let row = [items[i]], rowSum = items[i].value * scale, best = worst(row, rowSum, side, scale), j = i + 1;
    for (; j < items.length; j++) {
      const s2 = rowSum + items[j].value * scale, cand = row.concat(items[j]), wv = worst(cand, s2, side, scale);
      if (wv > best) break;
      row = cand; rowSum = s2; best = wv;
    }
    const thick = rowSum / side;
    let off = 0;
    for (const c of row) {
      const len = (c.value * scale) / thick;
      if (rw >= rh) layout(c, rx, ry + off, thick, len, sx, sy, height * F, out);
      else layout(c, rx + off, ry, len, thick, sx, sy, height * F, out);
      off += len;
    }
    if (rw >= rh) { rx += thick; rw -= thick; } else { ry += thick; rh -= thick; }
    i = j;
  }
}
/**
 * @param {PageNode[]} row
 * @param {number} sum
 * @param {number} side
 * @param {number} scale
 */
function worst(row, sum, side, scale) {
  let mx = 0, mn = Infinity;
  for (const c of row) { const a = c.value * scale; mx = Math.max(mx, a); mn = Math.min(mn, a); }
  const s2 = side * side, sum2 = sum * sum;
  return Math.max((s2 * mx) / sum2, sum2 / (s2 * mn));
}

/**
 * @param {number} h
 * @param {number} s
 * @param {number} l
 * @returns {number[]}
 */
function hsl(h, s, l) { // -> [r,g,b] 0..1
  s /= 100; l /= 100;
  /** @param {number} n */
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  /** @param {number} n */
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}

// ---------- render ----------
const canvas = /** @type {HTMLCanvasElement} */ (byId('c')), ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
// Set by applyHash before anything else uses them.
/** @type {PageNode} */
let tree;
/** @type {PageNode} */
let viewRoot;
/** @type {Leaf[]} */
let leaves = [];
const L = (() => { const v = [1, 2, 10], m = Math.hypot(...v); return v.map((x) => x / m); })();
const Ia = 0.16, Is = 0.84;
const BUFFER_COLOR = 'hsl(210 60% 55%)';
const BG = [0x11, 0x13, 0x18]; // --bg

function render() {
  const dpr = window.devicePixelRatio || 1, box = canvas.getBoundingClientRect();
  const W = Math.max(1, Math.round(box.width * dpr)), Hh = Math.max(1, Math.round(box.height * dpr));
  canvas.width = W; canvas.height = Hh;
  leaves = [];
  const saveDepth = viewRoot.depth; viewRoot.depth = 0; // ridges relative to the zoomed node
  (function rebase(n, d) { n._d = n.depth; n.depth = d; n.children?.forEach((c) => rebase(c, d + 1)); })(viewRoot, 0);
  layout(viewRoot, 0, 0, W, Hh, [0, 0], [0, 0], H, leaves);
  (function restore(n) { n.depth = /** @type {number} */ (n._d); n.children?.forEach(restore); })(viewRoot);
  viewRoot.depth = saveDepth;

  const img = ctx.createImageData(W, Hh), px = img.data;
  leaves.forEach((lf) => {
    const n = lf.node, sib = n.parent?.children ?? [n], j = sib.indexOf(n);
    const base = n.empty ? [0.22, 0.24, 0.28] : hsl(/** @type {number} */ (n.hue), 62, 46 + ((j * 7) % 18) - 6);
    const fade = n.faded ? 0.3 : 1; // deferred tools are not in the window: shown ghosted
    const x0 = Math.round(lf.x), y0 = Math.round(lf.y), x1 = Math.round(lf.x + lf.w), y1 = Math.round(lf.y + lf.h);
    for (let py = y0; py < y1; py++) {
      const ny = -(2 * lf.sy[1] * (py + 0.5) + lf.sy[0]);
      for (let pxx = x0; pxx < x1; pxx++) {
        const nx = -(2 * lf.sx[1] * (pxx + 0.5) + lf.sx[0]);
        const cos = (nx * L[0] + ny * L[1] + L[2]) / Math.sqrt(nx * nx + ny * ny + 1);
        const I = Ia + Is * Math.max(0, cos), o = (py * W + pxx) * 4;
        px[o] = BG[0] + (base[0] * I * 255 - BG[0]) * fade; px[o + 1] = BG[1] + (base[1] * I * 255 - BG[1]) * fade; px[o + 2] = BG[2] + (base[2] * I * 255 - BG[2]) * fade; px[o + 3] = 255;
      }
    }
  });
  ctx.putImageData(img, 0, 0);
  for (const lf of leaves) if (lf.node.name === 'Autocompact buffer') hatch(lf, dpr);

  // labels: group names on large groups, leaf names where they fit
  ctx.textBaseline = 'top'; ctx.shadowColor = '#000'; ctx.shadowBlur = 3 * dpr;
  for (const lf of leaves) {
    const fs = Math.min(13, Math.max(9, Math.sqrt(lf.w * lf.h) / (12 * dpr))) * dpr;
    if (lf.w < 46 * dpr || lf.h < fs * 2.4) continue;
    ctx.globalAlpha = lf.node.faded ? 0.55 : 1;
    ctx.font = '600 ' + fs + 'px system-ui'; ctx.fillStyle = '#fff';
    ctx.fillText(clip(lf.node.name, lf.w - 8 * dpr), lf.x + 4 * dpr, lf.y + 4 * dpr);
    ctx.font = fs * 0.9 + 'px system-ui'; ctx.fillStyle = '#ffffffcc';
    ctx.fillText(fmt(lf.node.value), lf.x + 4 * dpr, lf.y + 4 * dpr + fs * 1.2);
  }
  ctx.globalAlpha = 1; ctx.shadowBlur = 0;
  baseImage = ctx.getImageData(0, 0, W, Hh); // the hover highlight is drawn over a copy of this
  hoverTarget = null;
  crumbs();
}

// The autocompact buffer is reserved, not used: outlined and hatched like the rows not in context, not a cushion.
/**
 * @param {Leaf} box
 * @param {number} dpr
 */
function hatch({ x, y, w, h }, dpr) {
  const x0 = Math.round(x), y0 = Math.round(y), wd = Math.round(x + w) - x0, ht = Math.round(y + h) - y0;
  ctx.save();
  ctx.beginPath(); ctx.rect(x0, y0, wd, ht); ctx.clip();
  ctx.clearRect(x0, y0, wd, ht);
  ctx.globalAlpha = 0.6; ctx.strokeStyle = BUFFER_COLOR; ctx.lineWidth = 2 * dpr;
  ctx.beginPath();
  for (let d = 0; d < wd + ht; d += 5 * Math.SQRT2 * dpr) { ctx.moveTo(x0 + d, y0); ctx.lineTo(x0 + d - ht, y0 + ht); }
  ctx.stroke();
  ctx.strokeRect(x0 + dpr / 2, y0 + dpr / 2, wd - dpr, ht - dpr);
  ctx.restore();
}

// Highlight the box a click would zoom into: outline, light wash and a name tag.
/** @type {ImageData | null} */
let baseImage = null;
/** @type {PageNode | null} */
let hoverTarget = null;
/** @param {PageNode | null} target */
function drawHover(target) {
  if (target === hoverTarget || !baseImage) return;
  hoverTarget = target;
  ctx.putImageData(baseImage, 0, 0);
  canvas.style.cursor = target ? 'pointer' : 'default';
  if (!target) return;
  const dpr = window.devicePixelRatio || 1, [x, y, w, h] = /** @type {[number, number, number, number]} */ (target.rect), lw = 2 * dpr;
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = '#fff'; ctx.lineWidth = lw;
  ctx.strokeRect(x + lw / 2, y + lw / 2, w - lw, h - lw);
  const fs = 12 * dpr, pad = 5 * dpr;
  ctx.font = '600 ' + fs + 'px system-ui'; ctx.textBaseline = 'top';
  const label = clip(target.name + '  ' + fmt(target.value), Math.max(0, w - 2 * pad - 2 * lw));
  const tw = ctx.measureText(label).width;
  ctx.fillStyle = '#fff';
  ctx.fillRect(x + lw, y + lw, tw + 2 * pad, fs + 2 * pad);
  ctx.fillStyle = '#111';
  ctx.fillText(label, x + lw + pad, y + lw + pad);
}
/**
 * @param {string} t
 * @param {number} maxW
 */
function clip(t, maxW) { if (ctx.measureText(t).width <= maxW) return t; while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1); return t + '…'; }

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
  if (!byId('tdlg').hidden) { if (e.key === 'Escape') setTranscriptHash(false); return; }
  if (!dlgEl.hidden) return dialogKey(e);
  if (e.key !== 'Escape') return;
  // A live update may have dropped the open entry, hiding the panel: then Esc zooms out instead.
  if (view || detailOf(openRef)) openDetail(null); else if (viewRoot.parent) go(viewRoot.parent);
});
// The zoom path, once zoomed in (the context bar shows the total). Another view than the current session's starts with
// links back to it, to the earlier session shown and to the agents that started the one shown, and its root is named
// after the agent or earlier session, also at the top.
function crumbs() {
  const el = byId('crumbs'); el.innerHTML = '';
  if (!viewRoot.parent && !shownAgent && !shownSession) return;
  const chain = agentChain(shownAgent), session = sessionOption(shownSession);
  const sessionText = session ? sessionName(session) + ' (earlier, not live)' : 'earlier session';
  const rootName = shownAgent ? chain.at(-1)?.name ?? 'subagent' : shownSession ? sessionText : null;
  /**
   * @param {string} text
   * @param {string} title
   * @param {() => void} open
   */
  const link = (text, title, open) => { const a = document.createElement('a'); a.textContent = text; a.title = title; a.onclick = open; el.append(a, ' › '); };
  if (shownAgent || shownSession) link('main', mainTitle(), () => showView(null, null));
  if (shownAgent && shownSession) link(sessionText, 'An earlier session of this project', () => showView(shownSession, null));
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
  if (!total) { el.innerHTML = ''; return; }
  /**
   * @param {{ name: string, value: number } | undefined} n
   * @param {string} cls
   * @param {string} [hue]
   */
  const seg = (n, cls, hue) => n && n.value > 0 ? '<i' + (cls ? ' class="' + cls + '"' : '') + ' style="--w:' + n.value
    + (hue != null ? ';--c:' + hue : '') + '" title="' + esc(n.name + ': ' + fmt(n.value) + ' (' + (100 * n.value / total).toFixed(1) + '%)') + '"></i>' : '';
  const usage = DATA.usage ?? fmt(usedTotal) + ' / ' + fmt(total) + ' (' + Math.round(100 * usedTotal / total) + '%)';
  el.innerHTML = '<div class="cap"><span>Context window</span><span>' + esc(usage) + '</span></div>'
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
const bar = (value, mx, hue) => '<div class="bar"><i style="width:' + (100 * value / mx) + '%;--c:hsl(' + hue + ' 60% 55%)"></i></div>';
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
  return '<p class="note">MCP server' + (d.id !== d.name ? ' · tools named mcp__' + esc(d.id) + '__…' : '') + '</p>'
    + (d.instructions != null
      ? '<h4>Instructions · ≈' + fmt(d.tokens) + ' tokens</h4><p class="text">' + esc(d.instructions || '(empty)') + '</p>'
      : '<p class="note">No server instructions.</p>')
    + (tools.length ? '<h4>Tools · ' + tools.length + '</h4>' + tools.map((t) =>
      '<div class="prop"' + refAttr('tool:' + t.name) + '><code class="link">' + esc(t.name.slice(('mcp__' + d.id + '__').length)) + '</code><span>'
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
// ---------- content: what a tile actually holds (live page only; the server reads it from the transcript) ----------
// The sidebar shows a short summary (count, total, heaviest items); the dialog lists every item on the left and shows
// the selected one in full on the right. The list comes from /content?key=…, each item's text from &item=N.
// The open tile, replaced whole when another one opens: { key, title, ref, list (rows, or null), status (a STATUS key
// or null), raw (the list as last received), sel (index of the selected item), cache (item fetches by index:size),
// shown (the index:size on screen, also what a pending fetch checks it is still wanted), seq (list fetches) }.
/** @type {ContentView | null} */
let view = null;
const STATUS = { loading: 'Loading…', error: 'Could not reach the live server.', empty: 'Nothing in the transcript for this tile.' };
const ITEM_HUE = 330;
/**
 * @param {string} k
 * @param {string | number | null} [v]
 */
const store = (k, v) => { // the page's settings in localStorage: read with one argument, remove with null
  try { k = 'context-treemap:' + k; if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch {}
};
/**
 * @param {string} key
 * @param {number | null} [item]
 */
const contentUrl = (key, item) => '/content?key=' + encodeURIComponent(key) + (item != null ? '&item=' + item : '')
  + (shownView() && '&' + shownView());
/** @param {string | undefined} t */
const clock = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
/** @param {ContentRow[]} list */
const countLine = (list) => list.length + ' item' + (list.length === 1 ? '' : 's') + ' · ≈' + fmt(list.reduce((s, x) => s + x.tokens, 0)) + ' tokens';
/**
 * @param {string} key
 * @param {string} title
 * @param {string | undefined} ref
 */
function openContent(key, title, ref) {
  if (view?.key === key) Object.assign(view, { title, ref });
  else view = { key, title, ref, list: null, status: 'loading', raw: null, sel: null, cache: new Map(), shown: null, seq: 0 };
  openRef = null;
  renderContent(view); byId('side').scrollTop = 0;
  openDialog(view);
  refreshContent();
}
// Fetch the list again; re-render only when it changed, so reading isn't disturbed by live updates.
async function refreshContent() {
  const v = view;
  if (!v) return;
  const seq = ++v.seq;
  /** @type {string | null} */
  let raw = null;
  try { const r = await fetch(contentUrl(v.key)); if (r.ok || r.status === 404) raw = await r.text(); } catch {}
  if (v !== view || seq !== v.seq || (raw === v.raw && raw != null)) return;
  v.raw = raw; v.list = raw != null ? JSON.parse(raw) : null;
  v.status = raw == null ? 'error' : v.list ? null : 'empty';
  const side = byId('side'), scroll = side.scrollTop;
  renderContent(v); side.scrollTop = scroll;
  if (!dlgEl.hidden) renderDialog(v);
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
    + (list.length > 1 ? '<h4>Heaviest</h4>' + top.map((x) => row({ name: x.summary || '#' + (x.i + 1), title: x.summary, value: x.tokens }, mx, ITEM_HUE, { attrs: ' data-item="' + x.i + '"' })).join('') : '');
}

// ---------- the dialog ----------
const dlgEl = byId('dlg'), dsort = /** @type {HTMLSelectElement} */ (byId('dsort'));
const dwrap = /** @type {HTMLInputElement} */ (byId('dwrap'));
dsort.value = store('sort') === 'size' ? 'size' : 'time';
dwrap.checked = store('wrap') !== '0'; dlgEl.classList.toggle('wrap', dwrap.checked); // wrapped unless turned off
dsort.onchange = () => { store('sort', dsort.value); if (view) renderDialog(view, true); };
dwrap.onchange = () => { store('wrap', dwrap.checked ? '1' : '0'); dlgEl.classList.toggle('wrap', dwrap.checked); };
byId('dclose').onclick = () => closeDialog();
dlgEl.addEventListener('mousedown', (e) => { if (e.target === dlgEl) closeDialog(); }); // a click outside the box
byId('dview').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest('[data-agent]'));
  if (b) { closeDialog(); showAgent(b.dataset.agent ?? null); }
});
byId('dlist').addEventListener('click', (e) => {
  const r = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest('[data-item]'));
  if (r && view) select(view, Number(r.dataset.item));
});
const ordered = () => (view?.list ? (dsort.value === 'size' ? view.list.slice().sort((a, b) => b.tokens - a.tokens) : view.list) : []);
/**
 * @param {ContentView} v
 * @param {number} [item]
 */
function openDialog(v, item) {
  if (item != null) v.sel = item;
  dlgEl.hidden = false; tip.style.display = 'none';
  renderDialog(v, true);
}
function closeDialog() { dlgEl.hidden = true; }
// Draw the list (keeping its scroll unless reveal is set, which scrolls the selection into view) and the selected item.
/**
 * @param {ContentView} v
 * @param {boolean} [reveal]
 */
function renderDialog(v, reveal) {
  const list = byId('dlist');
  byId('dtitle').textContent = v.title;
  byId('dnote').textContent = v.status ? STATUS[v.status] : countLine(v.list);
  if (v.status) { list.innerHTML = ''; byId('dview').innerHTML = '<p class="note">' + STATUS[v.status] + '</p>'; v.shown = null; return; }
  const items = ordered(), mx = Math.max(1, ...items.map((x) => x.tokens));
  if (v.sel == null || !v.list[v.sel]) v.sel = items[0].i;
  const scroll = list.scrollTop;
  list.innerHTML = items.map((x) => '<div class="item' + (x.i === v.sel ? ' sel' : '') + (x.error ? ' err' : '') + '" data-item="' + x.i + '">'
    + '<span class="s" title="' + esc(x.summary) + '">' + esc(x.summary || '(empty)') + '</span><span class="v">' + fmt(x.tokens) + '</span>'
    + '<span class="m">#' + (x.i + 1) + (x.time ? ' · ' + clock(x.time) : '') + (x.error ? ' · error' : '') + '</span>'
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
  v.sel = i;
  for (const r of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#dlist .item'))) r.classList.toggle('sel', Number(r.dataset.item) === i);
  document.querySelector('#dlist .sel')?.scrollIntoView({ block: 'nearest' });
  loadItem(v);
}
// Show the selected item, fetching it unless cached; an item whose size changed (a call whose result came in) is fetched again.
/** @param {ContentView} v */
async function loadItem(v) {
  const sel = v.sel;
  if (v.status || sel == null) return;
  const size = v.list[sel].tokens, id = sel + ':' + size, el = byId('dview');
  if (v.shown === id) return;
  v.shown = id;
  let item = v.cache.get(id);
  if (!item) {
    el.innerHTML = '<p class="note">Loading…</p>';
    try { const r = await fetch(contentUrl(v.key, sel)); if (r.ok) item = await r.json(); } catch {}
    if (v !== view || v.shown !== id) return; // another tile or item was opened meanwhile
    if (!item) { el.innerHTML = '<p class="note">Could not load this item.</p>'; v.shown = null; return; }
    v.cache.set(id, item);
  }
  el.innerHTML = '<p class="sum">#' + (sel + 1) + (item.time ? ' · ' + clock(item.time) : '') + ' · ≈' + fmt(size) + ' tokens' + (item.error ? ' · error' : '') + '</p>'
    + (item.agent ? '<p class="actions"><button class="btn" data-agent="' + esc(item.agent) + '">Show this subagent\'s context</button></p>' : '')
    + item.sections.map((x) => '<h4>' + esc(x.label) + ' · ≈' + fmt(x.tokens) + '</h4>' + sectionHtml(x)).join('');
  el.scrollTop = 0;
}
// An item's section: a call's input as one row per argument, or a text. `pre` draws each text (the transcript cuts
// long ones short).
/**
 * @param {ContentItem['sections'][number]} x
 * @param {(text: string) => string} [pre]
 */
function sectionHtml(x, pre = (t) => '<pre>' + esc(t) + '</pre>') {
  if (x.input) return '<div class="kv">' + (Object.entries(x.input).map(([k, v]) => '<code>' + esc(k) + '</code>' + pre(typeof v === 'string' ? v : JSON.stringify(v, null, 2))).join('')
    || '<code>(no arguments)</code><span></span>') + '</div>';
  return pre(x.text ?? '') + (x.cut ? '<p class="note">… ' + x.cut + ' more characters not shown.</p>' : '');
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
      + (d.tokens ? ' · ≈' + fmt(d.tokens) + ' tokens in the listing of every session' : '') + '</p>'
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
      : '<p class="note">No local folder: built into Claude Code, a claude.ai skill, provided by an MCP server, or installed where this page does not look.</p>');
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
/** @param {string[]} p */
const hashFor = (p) => {
  const q = new URLSearchParams(shownView());
  if (p.length) q.set('path', p.join('>'));
  if (transcriptShown) q.set('transcript', '1'); // the transcript dialog stays open (see transcript.js)
  return '#' + q;
};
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
  const session = LIVE ? q.get('session') || null : null, agent = LIVE ? q.get('agent') || null : null;
  const switched = session !== shownSession || agent !== shownAgent;
  if (switched) { // another view: its own model comes over its own stream
    shownSession = session; shownAgent = agent; pending ||= DATA.session !== session || DATA.agent !== agent;
    view = null; openRef = null; closeDialog(); renderDetail(); agentPicker();
    if (pending) { DATA = { ...DATA, nodes: [], sidebar: [] }; tree = buildTree(); panels(); }
  }
  if (switched || !events) connect();
  tree ??= buildTree();
  viewRoot = resolve(hashPath());
  render();
  if (LIVE) syncTranscript(q.get('transcript') === '1');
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
function connect() {
  if (!LIVE) return;
  events?.close();
  const live = byId('live'), label = /** @type {HTMLElement} */ (live.querySelector('span'));
  const stream = events = new EventSource('/events' + (shownView() && '?' + shownView()));
  /** @param {boolean} on */
  const connected = (on) => { live.classList.toggle('on', on && !shownSession); label.textContent = !on ? 'reconnecting' : shownSession ? 'not live' : 'live'; };
  // Remove and re-add the class (with a reflow in between) so the animation starts over on every update.
  const blink = () => { live.classList.remove('blink'); void live.offsetWidth; live.classList.add('blink'); };
  const { details: _, ...model } = DATA;
  let last = pending ? '' : JSON.stringify(model); // the model without its details, as the server sends it
  live.hidden = false;
  stream.onopen = () => connected(true);
  stream.onerror = () => { connected(false); if (stream.readyState === EventSource.CLOSED && shownView()) showView(null, null); };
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
    pending = false;
    panels(); retoggle(); blink(); refreshContent(); refreshTranscript();
  };
}
