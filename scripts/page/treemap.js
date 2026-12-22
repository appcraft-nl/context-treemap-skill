// The treemap: the page model's tree, its squarified layout with cushions, and drawing it on the canvas with the
// hover highlight. Inlined ahead of client.js, which holds the view shown (viewRoot) and calls render().
/** @type {Record<string, number>} */
const HUES = { 'System prompt':210, 'System tools':190, 'System tools (deferred)':190, 'MCP tools (loaded)':12, 'MCP tools (deferred)':24,
  'MCP server instructions':35, 'Custom agents':280, 'Memory files':130, 'Skills':55, 'Messages':330, 'Free space':0, 'Autocompact buffer':0,
  'Tools loaded this session':18, 'Other at start':250, 'Tool schemas at start':190, 'Deferred tool names':24, 'Agent listing':280,
  'Environment & session':250, 'Compaction summary':300, 'Project instructions':130,
  'Tool definitions':190, 'Unattributed context':250 };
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
