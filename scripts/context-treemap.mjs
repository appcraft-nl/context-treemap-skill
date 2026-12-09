#!/usr/bin/env node
// Render Claude Code `/context` output as a SequoiaView-style cushion treemap.
//
//   node context-treemap.mjs                 # inside Claude Code: latest /context output of the current session
//                                            # (falls back to running `claude -p /context` in the cwd)
//   node context-treemap.mjs ctx.md          # parse a saved /context markdown dump
//   claude -p /context | node context-treemap.mjs -
//   options: -o <file.html>          output path (default: $TMPDIR/context-treemap.html)
//            --history project|all|none  transcripts to scan for tool-result usage (default: project = cwd)
//            --days <n>               only transcripts from the last n days
//            --fresh                  ignore the session; always run `claude -p /context`
//            --no-open                don't open the browser
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days'];
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o', join(tmpdir(), 'context-treemap.html')));
const historyScope = opt('--history', 'project');
const days = Number(opt('--days', 0)) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

// ---------- transcript helpers ----------
// Tokens are estimated (≈ chars/4 for text, ~1.5k per image); tool inputs count too, since they stay in context.
const projectsRoot = join(homedir(), '.claude', 'projects');
const projectDir = (cwd) => join(projectsRoot, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
function jsonlFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...jsonlFiles(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
const estTok = (c) => {
  if (c == null) return 0;
  if (typeof c === 'string') return Math.ceil(c.length / 4);
  if (Array.isArray(c)) return c.reduce((s, b) => s + estTok(b), 0);
  if (c.type === 'text') return estTok(c.text);
  if (c.type === 'image') return 1500;
  if (c.type === 'tool_reference') return 0;
  return Math.ceil(JSON.stringify(c).length / 4);
};
// Record one tool_use / tool_result block into a Map keyed by tool_use_id.
function recordCall(calls, b) {
  if (b.type === 'tool_use') {
    const x = calls.get(b.id) ?? {};
    Object.assign(x, { name: b.name, input: estTok(JSON.stringify(b.input ?? {})) });
    calls.set(b.id, x);
    return true;
  }
  if (b.type === 'tool_result') {
    const x = calls.get(b.tool_use_id) ?? {};
    x.result = estTok(b.content); calls.set(b.tool_use_id, x);
    return true;
  }
  return false;
}
// Aggregate recorded calls into server -> tool groups.
function groupCalls(calls) {
  const tools = new Map();
  for (const c of calls.values()) {
    if (!c.name) continue;
    const t = tools.get(c.name) ?? { calls: 0, input: 0, result: 0, max: 0 };
    const v = (c.input ?? 0) + (c.result ?? 0);
    t.calls++; t.input += c.input ?? 0; t.result += c.result ?? 0; t.max = Math.max(t.max, v);
    tools.set(c.name, t);
  }
  const groups = new Map();
  for (const [name, t] of tools) {
    const m = name.match(/^mcp__(.+?)__(.+)$/);
    const [server, tool] = m ? [m[1], m[2]] : ['built-in', name];
    if (!groups.has(server)) groups.set(server, []);
    groups.get(server).push({ name: tool, full: name, value: t.input + t.result, ...t });
  }
  return { calls: [...tools.values()].reduce((s, t) => s + t.calls, 0), groups: [...groups].map(([name, children]) => ({ name, children })) };
}

// ---------- current session: latest /context output + what the messages are made of ----------
function sessionTranscript() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id || !existsSync(projectsRoot)) return null;
  const local = join(projectDir(process.cwd()), id + '.jsonl');
  if (existsSync(local)) return local;
  for (const d of readdirSync(projectsRoot)) { const p = join(projectsRoot, d, id + '.jsonl'); if (existsSync(p)) return p; }
  return null;
}
function fromSession(file) {
  const entries = [];
  let ctxIdx = -1;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    entries.push(o);
    const c = o.message?.content;
    if (o.type === 'user' && typeof c === 'string' && c.startsWith('## Context Usage')) ctxIdx = entries.length - 1;
  }
  if (ctxIdx < 0) return null;
  // Count only what was in context when /context ran: after the last compaction, before the output itself.
  let start = 0;
  for (let i = 0; i < ctxIdx; i++) if (entries[i].type === 'system' && entries[i].subtype === 'compact_boundary') start = i + 1;
  const buckets = { 'Your messages & commands': 0, "Claude's replies": 0, Thinking: 0, Images: 0 };
  const calls = new Map();
  for (let i = start; i < ctxIdx; i++) {
    const o = entries[i];
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) continue;
    const textKey = o.type === 'user' ? 'Your messages & commands' : "Claude's replies";
    const c = o.message?.content;
    if (typeof c === 'string') { buckets[textKey] += estTok(c); continue; }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (recordCall(calls, b)) continue;
      if (b.type === 'text') buckets[textKey] += estTok(b.text);
      else if (b.type === 'thinking') buckets.Thinking += estTok(b.thinking);
      else if (b.type === 'redacted_thinking') buckets.Thinking += estTok(b.data);
      else if (b.type === 'image') buckets.Images += 1500;
    }
  }
  return { md: entries[ctxIdx].message.content, time: entries[ctxIdx].timestamp, buckets, tools: groupCalls(calls) };
}

let md, session = null, source;
if (input === '-') { md = readFileSync(0, 'utf8'); source = { kind: 'stdin' }; }
else if (input) { md = readFileSync(input, 'utf8'); source = { kind: 'file', path: input }; }
else {
  const file = !flag('--fresh') && sessionTranscript();
  session = file ? fromSession(file) : null;
  if (session) { md = session.md; source = { kind: 'session', time: session.time }; }
  else {
    if (file) process.stderr.write('No /context output in this session yet (run /context first to see this conversation).\n');
    process.stderr.write('Running `claude -p /context` …\n');
    const opts = { encoding: 'utf8', maxBuffer: 64 << 20 };
    // On Windows an npm-installed `claude` is a .cmd shim, which only starts through a shell.
    // A single command string avoids Node's DEP0190 warning for args combined with `shell`.
    md = process.platform === 'win32' ? execSync('claude -p /context', opts) : execFileSync('claude', ['-p', '/context'], opts);
    source = { kind: 'fresh' };
  }
}

// ---------- parse markdown ----------
const num = (s) => {
  const m = String(s).replace(/[~,\s]/g, '').match(/^([\d.]+)([km]?)/i);
  if (!m) return 0;
  return Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1));
};

const tables = {};
let section = null;
let meta = {};
for (const raw of md.split('\n')) {
  const line = raw.trim();
  const h = line.match(/^#{2,4}\s+(.*)/);
  if (h) { section = h[1].trim(); continue; }
  const kv = line.match(/^\*\*(.+?):\*\*\s*(.*)$/);
  if (kv) { meta[kv[1]] = kv[2].trim(); continue; }
  if (!line.startsWith('|') || !section) continue;
  const cells = line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map((c) => c.trim());
  if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
  const t = (tables[section] ??= { headers: null, rows: [] });
  if (!t.headers) t.headers = cells;
  else t.rows.push(Object.fromEntries(t.headers.map((k, i) => [k, cells[i] ?? ''])));
}

const catTable = tables['Estimated usage by category'];
if (!catTable) {
  console.error('Could not find the "Estimated usage by category" table in the input.');
  process.exit(1);
}
const categories = catTable.rows.map((r) => ({ name: r.Category, value: num(r.Tokens) }));

// Group a detail table into section -> group -> leaf.
const grouped = (table, groupKey, nameKey, label = (s) => s) => {
  const groups = new Map();
  for (const r of table?.rows ?? []) {
    const g = r[groupKey] || 'other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ name: label(r[nameKey]), full: r[nameKey], value: num(r.Tokens) });
  }
  return [...groups].map(([name, children]) => ({ name, children }));
};

const tokenCol = (table) => table?.headers.find((h) => /tokens/i.test(h));
const details = {
  // Interactive /context lists only loaded MCP tools here (plus "and N more"); `claude -p` lists every tool.
  mcp: grouped(tables['MCP Tools'], 'Server', 'Tool', (t) => t.replace(/^mcp__.+?__/, '')),
  // Interactive only: deferred tools per server, sized as if all were loaded.
  mcpDeferred: (tables['Other MCP tools, by server']?.rows ?? []).map((r) => ({
    name: r.Server || 'other', value: num(r[tokenCol(tables['Other MCP tools, by server'])]), tools: r.Tools,
  })),
  skills: grouped(tables['Skills'], 'Source', 'Skill'),
  memory: grouped(tables['Memory Files'], 'Type', 'Path', (p) => p.split('/').slice(-2).join('/')),
  agents: grouped(tables['Custom Agents'], 'Source', 'Agent Type'),
  messages: [],
};

// Split "Messages" using the transcript, scaled so the parts add up to /context's own total.
if (session) {
  const total = categories.find((c) => c.name === 'Messages')?.value ?? 0;
  const parts = Object.entries(session.buckets).map(([name, value]) => ({ name, value }));
  const toolGroups = session.tools.groups.map((g) => ({ name: g.name, children: g.children.map((c) => ({ ...c })) }));
  const estimate = parts.reduce((s, p) => s + p.value, 0) + toolGroups.reduce((s, g) => s + g.children.reduce((a, c) => a + c.value, 0), 0);
  const k = estimate ? total / estimate : 0;
  for (const p of parts) p.value = Math.round(p.value * k);
  for (const g of toolGroups) for (const c of g.children) for (const f of ['value', 'input', 'result', 'max']) c[f] = Math.round(c[f] * k);
  details.messages = [...parts, { name: 'Tool calls', children: toolGroups, note: 'Inputs and results of tool calls in this conversation.' }];
}

// ---------- transcripts: what tool calls put into context, across sessions ----------
function scanHistory(scope) {
  if (scope === 'none' || !existsSync(projectsRoot)) return null;
  const dirs = scope === 'all' ? readdirSync(projectsRoot).map((d) => join(projectsRoot, d)) : [projectDir(process.cwd())];
  const since = days ? Date.now() - days * 864e5 : 0;
  const calls = new Map();
  const sessions = new Set();
  for (const d of dirs) {
    if (!existsSync(d) || !statSync(d).isDirectory()) continue;
    for (const f of jsonlFiles(d)) {
      if (since && statSync(f).mtimeMs < since) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.includes('"tool_')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if ((o.type !== 'assistant' && o.type !== 'user') || !Array.isArray(o.message?.content)) continue;
        if (since && o.timestamp && Date.parse(o.timestamp) < since) continue;
        for (const b of o.message.content) if (recordCall(calls, b) && b.type === 'tool_use') sessions.add(o.sessionId);
      }
    }
  }
  return { scope, days, sessions: sessions.size, ...groupCalls(calls) };
}
const history = scanHistory(historyScope);

const data = { meta, categories, details, history, source, generated: new Date().toISOString() };

// ---------- HTML ----------
const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>Context treemap</title>
<style>
  :root { color-scheme: dark; --bg:#111318; --panel:#181b22; --line:#2a2f3a; --fg:#e6e8ee; --dim:#8b93a5; }
  * { box-sizing: border-box; }
  body { margin:0; font:13px/1.4 ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--fg);
         display:grid; grid-template-columns: 1fr 340px; grid-template-rows: auto 1fr; height:100vh; }
  header { grid-column: 1 / -1; display:flex; gap:20px; align-items:center; padding:10px 16px; border-bottom:1px solid var(--line); }
  header h1 { font-size:14px; margin:0; font-weight:600; }
  header .stat { color:var(--dim); }
  header label { color:var(--dim); display:flex; gap:6px; align-items:center; cursor:pointer; }
  #crumbs { color:var(--dim); margin-left:auto; }
  #crumbs a { color:var(--fg); cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
  #wrap { position:relative; min-height:0; }
  canvas { position:absolute; inset:0; width:100%; height:100%; }
  #tip { position:fixed; pointer-events:none; background:#000d; border:1px solid var(--line); padding:6px 9px; border-radius:6px;
         font-size:12px; display:none; max-width:420px; z-index:2; }
  #tip b { display:block; } #tip span { color:var(--dim); }
  aside { border-left:1px solid var(--line); background:var(--panel); overflow:auto; padding:12px 14px; }
  aside h2 { font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:var(--dim); margin:14px 0 8px; }
  aside h2:first-child { margin-top:0; }
  .row { display:grid; grid-template-columns: 1fr auto; gap:2px 10px; margin-bottom:7px; }
  .row .n { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .row .v { color:var(--dim); font-variant-numeric: tabular-nums; }
  .bar { grid-column: 1 / -1; height:4px; background:#262b36; border-radius:2px; overflow:hidden; }
  .bar i { display:block; height:100%; }
  .note { color:var(--dim); font-size:12px; }
  select { background:var(--panel); color:var(--fg); border:1px solid var(--line); border-radius:6px; padding:3px 6px; font:inherit; }
  body.history .ctx-only, body:not(.history) .hist-only { display:none; }
</style></head>
<body>
<header>
  <h1>Context usage</h1>
  <select id="view">
    <option value="context">Context window (fresh session)</option>
    <option value="history">Tool calls (transcripts)</option>
  </select>
  <span class="stat" id="stat"></span>
  <label class="ctx-only"><input type="checkbox" id="deferred"> deferred tool schemas</label>
  <label class="ctx-only"><input type="checkbox" id="free"> free space &amp; buffer</label>
  <label class="hist-only"><input type="checkbox" id="builtin" checked> built-in tools</label>
  <span id="crumbs"></span>
</header>
<div id="wrap"><canvas id="c"></canvas></div>
<aside id="side"></aside>
<div id="tip"></div>
<script>
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};
const fmt = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
const HUES = { 'System prompt':210, 'System tools':190, 'System tools (deferred)':190, 'MCP tools':12, 'MCP tools (loaded)':12, 'MCP tools (deferred)':24,'MCP server instructions':35,
  'Custom agents':280, 'Memory files':130, 'Skills':55, 'Messages':330, 'Free space':0, 'Autocompact buffer':0 };
const hueFor = (name, i) => HUES[name] ?? (i * 47) % 360;

// ---------- tree ----------
const view = () => document.getElementById('view').value;
function finish(root) {
  const sumOf = (node) => node.children ? (node.value = node.children.reduce((s, c) => s + sumOf(c), 0)) : node.value;
  sumOf(root);
  (function prune(n) { if (n.children) { n.children = n.children.filter((c) => c.value > 0); n.children.forEach(prune); } })(root);
  root.children.forEach((c, i) => { const h = hueFor(c.name, i); (function paint(n, d, hue) { n.hue = hue; n.depth = d; n.children?.forEach((k, j) => { k.parent = n; paint(k, d + 1, d === 1 && k.children ? hue + ((j % 6) - 2.5) * 16 : hue); }); })(c, 1, h); c.parent = root; });
  root.depth = 0;
  return root;
}
function buildHistoryTree() {
  const withBuiltin = document.getElementById('builtin').checked;
  const groups = (DATA.history?.groups ?? []).filter((g) => withBuiltin || g.name !== 'built-in').map((g) => ({ name: g.name, children: g.children.map((c) => ({ ...c })) }));
  return finish({ name: 'tool calls', children: groups });
}
function buildTree() {
  if (view() === 'history') return buildHistoryTree();
  const withDeferred = document.getElementById('deferred').checked;
  const withFree = document.getElementById('free').checked;
  const cats = DATA.categories;
  const get = (n) => cats.find((c) => c.name === n)?.value ?? 0;
  const kids = [];
  // Interactive /context splits loaded MCP tools from deferred ones; claude -p lists every tool in one table.
  const split = DATA.details.mcpDeferred.length > 0;

  for (const c of cats) {
    const n = c.name;
    if (/deferred/i.test(n) && !withDeferred) continue;
    if (n === 'MCP tools (deferred)' && !split) continue; // merged into "MCP tools" below
    if ((n === 'Free space' || n === 'Autocompact buffer') && !withFree) continue;
    let node = { name: n, value: c.value };
    if (n === 'MCP tools (deferred)') {
      node = { name: n, children: DATA.details.mcpDeferred.map((d) => ({ ...d, name: d.name + (d.tools ? ' · ' + d.tools + ' tools' : '') })),
        note: 'Only tool names are in context. Sizes are what each server would cost if all its tools were loaded.' };
    } else if (n === 'MCP tools') {
      if (split) node = DATA.details.mcp.length ? { name: 'MCP tools (loaded)', children: DATA.details.mcp, note: 'Tools whose full schema is in context.' } : { name: 'MCP tools (loaded)', value: c.value };
      else if (withDeferred && DATA.details.mcp.length) node = { name: 'MCP tools', children: DATA.details.mcp, note: 'Per-tool cost is the full schema; deferred tools only pay it after ToolSearch loads them.' };
      else node = { name: 'MCP tools (loaded)', value: get('MCP tools'), note: 'Tools whose full schema is in context. Enable "deferred tool schemas" to see per-tool sizes, incl. tools only loaded on demand.' };
    } else if (n === 'Messages' && DATA.details.messages.length) {
      node.children = DATA.details.messages;
      node.note = 'Split estimated from the transcript (≈ chars/4), scaled to the Messages total from /context.';
    } else if (n === 'Skills' && DATA.details.skills.length) node.children = DATA.details.skills;
    else if (n === 'Memory files' && DATA.details.memory.length) node.children = DATA.details.memory;
    else if (n === 'Custom agents' && DATA.details.agents.length) node.children = DATA.details.agents;
    if (n === 'Free space' || n === 'Autocompact buffer') node.empty = true;
    kids.push(node);
  }
  return finish({ name: 'context', children: kids });
}

// ---------- squarified layout + cushions (van Wijk & van de Wetering, 1999) ----------
const H = 0.75, F = 0.75; // ridge height, height falloff per level
function addRidge(x1, x2, h, s) { const w = x2 - x1; if (w <= 0) return; s[0] += 4 * h * (x2 + x1) / w; s[1] -= 4 * h / w; }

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
function worst(row, sum, side, scale) {
  let mx = 0, mn = Infinity;
  for (const c of row) { const a = c.value * scale; mx = Math.max(mx, a); mn = Math.min(mn, a); }
  const s2 = side * side, sum2 = sum * sum;
  return Math.max((s2 * mx) / sum2, sum2 / (s2 * mn));
}

function hsl(h, s, l) { // -> [r,g,b] 0..1
  s /= 100; l /= 100; const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}

// ---------- render ----------
const canvas = document.getElementById('c'), ctx = canvas.getContext('2d');
let tree, viewRoot, leaves = [];
const L = (() => { const v = [1, 2, 10], m = Math.hypot(...v); return v.map((x) => x / m); })();
const Ia = 0.16, Is = 0.84;

function render() {
  const dpr = window.devicePixelRatio || 1, box = canvas.getBoundingClientRect();
  const W = Math.max(1, Math.round(box.width * dpr)), Hh = Math.max(1, Math.round(box.height * dpr));
  canvas.width = W; canvas.height = Hh;
  leaves = [];
  const saveDepth = viewRoot.depth; viewRoot.depth = 0; // ridges relative to the zoomed node
  (function rebase(n, d) { n._d = n.depth; n.depth = d; n.children?.forEach((c) => rebase(c, d + 1)); })(viewRoot, 0);
  layout(viewRoot, 0, 0, W, Hh, [0, 0], [0, 0], H, leaves);
  (function restore(n) { n.depth = n._d; n.children?.forEach(restore); })(viewRoot);
  viewRoot.depth = saveDepth;

  const img = ctx.createImageData(W, Hh), px = img.data;
  leaves.forEach((lf, idx) => {
    const n = lf.node, sib = n.parent?.children ?? [n], j = sib.indexOf(n);
    const base = n.empty ? [0.22, 0.24, 0.28] : hsl(n.hue, 62, 46 + ((j * 7) % 18) - 6);
    lf.color = base;
    const x0 = Math.round(lf.x), y0 = Math.round(lf.y), x1 = Math.round(lf.x + lf.w), y1 = Math.round(lf.y + lf.h);
    for (let py = y0; py < y1; py++) {
      const ny = -(2 * lf.sy[1] * (py + 0.5) + lf.sy[0]);
      for (let pxx = x0; pxx < x1; pxx++) {
        const nx = -(2 * lf.sx[1] * (pxx + 0.5) + lf.sx[0]);
        const cos = (nx * L[0] + ny * L[1] + L[2]) / Math.sqrt(nx * nx + ny * ny + 1);
        const I = Ia + Is * Math.max(0, cos), o = (py * W + pxx) * 4;
        px[o] = base[0] * I * 255; px[o + 1] = base[1] * I * 255; px[o + 2] = base[2] * I * 255; px[o + 3] = 255;
      }
    }
  });
  ctx.putImageData(img, 0, 0);

  // labels: group names on large groups, leaf names where they fit
  ctx.textBaseline = 'top'; ctx.shadowColor = '#000'; ctx.shadowBlur = 3 * dpr;
  for (const lf of leaves) {
    const fs = Math.min(13, Math.max(9, Math.sqrt(lf.w * lf.h) / (12 * dpr))) * dpr;
    if (lf.w < 46 * dpr || lf.h < fs * 2.4) continue;
    ctx.font = '600 ' + fs + 'px system-ui'; ctx.fillStyle = '#fff';
    const t1 = clip(lf.node.name, lf.w - 8 * dpr); ctx.fillText(t1, lf.x + 4 * dpr, lf.y + 4 * dpr);
    ctx.font = fs * 0.9 + 'px system-ui'; ctx.fillStyle = '#ffffffcc';
    ctx.fillText(fmt(lf.node.value), lf.x + 4 * dpr, lf.y + 4 * dpr + fs * 1.2);
  }
  ctx.shadowBlur = 0;
  baseImage = ctx.getImageData(0, 0, W, Hh); // the hover highlight is drawn over a copy of this
  hoverTarget = null;
  crumbs();
}

// Highlight the box a click would zoom into: outline, light wash and a name tag.
let baseImage = null, hoverTarget = null;
function drawHover(target) {
  if (target === hoverTarget || !baseImage) return;
  hoverTarget = target;
  ctx.putImageData(baseImage, 0, 0);
  canvas.style.cursor = target ? 'pointer' : 'default';
  if (!target) return;
  const dpr = window.devicePixelRatio || 1, [x, y, w, h] = target.rect, lw = 2 * dpr;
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
function clip(t, maxW) { if (ctx.measureText(t).width <= maxW) return t; while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1); return t + '…'; }

// ---------- interaction ----------
const tip = document.getElementById('tip');
function leafAt(e) {
  const dpr = window.devicePixelRatio || 1, b = canvas.getBoundingClientRect();
  const x = (e.clientX - b.left) * dpr, y = (e.clientY - b.top) * dpr;
  return leaves.find((l) => x >= l.x && x < l.x + l.w && y >= l.y && y < l.y + l.h);
}
function path(n) { const p = []; for (let c = n; c; c = c.parent) p.unshift(c); return p; }
// The child of the current view that contains the leaf, if it can be zoomed into.
function zoomTarget(lf) {
  if (!lf) return null;
  const p = path(lf.node), next = p[p.indexOf(viewRoot) + 1];
  return next?.children ? next : null;
}
canvas.addEventListener('mousemove', (e) => {
  const lf = leafAt(e);
  drawHover(zoomTarget(lf));
  if (!lf) { tip.style.display = 'none'; return; }
  const n = lf.node, total = tree.value;
  const trail = path(n).slice(1).map((c) => c.name).join(' › ');
  const note = path(n).map((c) => c.note).filter(Boolean)[0];
  const callInfo = n.calls ? '<br>' + n.calls + ' calls · results ≈' + fmt(n.result) + ' · inputs ≈' + fmt(n.input) + ' · largest call ≈' + fmt(n.max) : '';
  tip.innerHTML = '<b>' + esc(n.full || n.name) + '</b>' + (n.calls ? '≈' : '') + fmt(n.value) + ' tokens · ' + (100 * n.value / total).toFixed(1) + '% of view' + callInfo
    + '<br><span>' + esc(trail) + '</span>' + (note ? '<br><span>' + esc(note) + '</span>' : '');
  tip.style.display = 'block';
  tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px';
  tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 8) + 'px';
});
canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; drawHover(null); });
canvas.addEventListener('click', (e) => { // zoom one level towards the clicked leaf
  const target = zoomTarget(leafAt(e));
  if (target) go(target);
});
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); if (viewRoot.parent) go(viewRoot.parent); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && viewRoot.parent) go(viewRoot.parent); });
function crumbs() {
  const el = document.getElementById('crumbs'); el.innerHTML = '';
  path(viewRoot).forEach((n, i, a) => {
    const s = document.createElement(i < a.length - 1 ? 'a' : 'span'); s.textContent = n.name + ' (' + fmt(n.value) + ')';
    if (i < a.length - 1) s.onclick = () => go(n);
    el.append(s); if (i < a.length - 1) el.append(' › ');
  });
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ---------- sidebar ----------
function sidebar() {
  const side = document.getElementById('side'), cats = DATA.categories;
  const bars = (title, rows, hue, note) => {
    if (!rows.length) return '';
    const mx = Math.max(...rows.map((r) => r.value));
    return '<h2>' + title + '</h2>' + (note ? '<p class="note">' + note + '</p>' : '') + rows.map((r) =>
      '<div class="row"><span class="n" title="' + esc(r.title || r.name) + '">' + esc(r.name) + '</span><span class="v">' + fmt(r.value) + '</span>'
      + '<div class="bar"><i style="width:' + (100 * r.value / mx) + '%;background:hsl(' + hue + ' 60% 55%)"></i></div></div>').join('');
  };
  const servers = DATA.details.mcp.map((g) => ({ name: g.name.replace(/^claude_ai_/, 'claude.ai › '), title: g.name,
    value: g.children.reduce((s, c) => s + c.value, 0), count: g.children.length }))
    .sort((a, b) => b.value - a.value).map((s) => ({ ...s, name: s.name + '  ·  ' + s.count + ' tools' }));
  const tools = DATA.details.mcp.flatMap((g) => g.children.map((c) => ({ name: c.name, title: c.full, value: c.value, server: g.name })))
    .sort((a, b) => b.value - a.value).slice(0, 20).map((t) => ({ ...t, name: t.name + '  (' + t.server.replace(/^claude_ai_/, '') + ')' }));
  const skills = DATA.details.skills.flatMap((g) => g.children).sort((a, b) => b.value - a.value).slice(0, 12);
  const H = DATA.history;
  if (view() === 'history') {
    if (!H || !H.groups.length) { side.innerHTML = '<p class="note">No tool calls found in the scanned transcripts.</p>'; return; }
    const hServers = H.groups.map((g) => ({ name: g.name.replace(/^claude_ai_/, 'claude.ai › ') + '  ·  ' + g.children.reduce((s, c) => s + c.calls, 0) + ' calls',
      title: g.name, value: g.children.reduce((s, c) => s + c.value, 0) })).sort((a, b) => b.value - a.value);
    const all = H.groups.flatMap((g) => g.children);
    const hTools = all.slice().sort((a, b) => b.value - a.value).slice(0, 20).map((t) => ({ name: t.name + '  ·  ' + t.calls + '×', title: t.full, value: t.value }));
    const perCall = all.filter((t) => t.calls >= 2).map((t) => ({ name: t.name, title: t.full, value: Math.round(t.value / t.calls) }))
      .sort((a, b) => b.value - a.value).slice(0, 15);
    side.innerHTML =
      '<p class="note">Estimated tokens (≈ chars/4) that tool inputs and results added to conversations. Scope: ' + esc(H.scope)
      + (H.days ? ', last ' + H.days + ' days' : '') + ' · ' + H.sessions + ' sessions · ' + H.calls + ' calls.</p>'
      + bars('By server', hServers, 12)
      + bars('Heaviest tools (total)', hTools, 12)
      + bars('Heaviest per call (avg, ≥2 calls)', perCall, 35);
    return;
  }
  const split = DATA.details.mcpDeferred.length > 0;
  const deferred = DATA.details.mcpDeferred.map((d) => ({ name: d.name.replace(/^claude_ai_/, 'claude.ai › ') + (d.tools ? '  ·  ' + d.tools + ' tools' : ''), title: d.name, value: d.value }))
    .sort((a, b) => b.value - a.value);
  const msgs = DATA.details.messages.flatMap((m) => m.children
    ? m.children.map((g) => ({ name: 'Tool calls › ' + g.name.replace(/^claude_ai_/, 'claude.ai › '), title: g.name, value: g.children.reduce((s, c) => s + c.value, 0) }))
    : [m]).sort((a, b) => b.value - a.value);
  side.innerHTML =
    bars('Categories', cats.filter((c) => c.value > 0).map((c) => ({ name: c.name, value: c.value })), 210)
    + bars('Messages', msgs, 330, 'Estimated split from the transcript, scaled to the /context total.')
    + (split
      ? bars('Loaded MCP tools by server', servers, 12, 'Full schemas currently in context.')
        + bars('Heaviest loaded MCP tools', tools, 12)
        + bars('Deferred MCP servers', deferred, 24, 'Cost if every tool were loaded. Only the names are in context now, so removing one saves little; its server instructions are always in context.')
      : bars('MCP tool schemas by server', servers, 12, 'Full schema size per server, including deferred tools. A deferred tool costs only its name until ToolSearch loads it, so removing a server saves far less than this suggests; its server instructions are always in context.')
        + bars('Heaviest MCP tool schemas', tools, 12))
    + bars('Heaviest skills', skills, 55);
}

const SRC = DATA.source || {};
document.querySelector('#view option[value=context]').textContent =
  SRC.kind === 'session' ? 'Context window (this session)' : SRC.kind === 'fresh' ? 'Context window (fresh session)' : 'Context window';
function stat() {
  const H = DATA.history;
  const when = SRC.kind === 'session' && SRC.time ? '/context at ' + new Date(SRC.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  document.getElementById('stat').textContent = view() === 'history'
    ? (H ? H.calls + ' calls · ' + H.sessions + ' sessions · ' + H.scope + (H.days ? ' · ' + H.days + 'd' : '') : 'no transcripts scanned')
    : [DATA.meta.Model, DATA.meta.Tokens, when].filter(Boolean).join(' · ');
}
function rebuildTree() { document.body.classList.toggle('history', view() === 'history'); stat(); sidebar(); tree = buildTree(); }

// ---------- browser history: the URL hash holds the view and the zoom path ----------
// (location.hash rather than pushState, so back/forward and deep links also work on file:// pages)
const names = (n) => path(n).slice(1).map((c) => c.name);
const hashFor = (v, p) => { const q = new URLSearchParams({ view: v }); if (p.length) q.set('path', p.join('>')); return '#' + q; };
function resolve(p) { // deepest node along the named path that still exists
  let n = tree;
  for (const name of p) { const c = n.children?.find((k) => k.name === name && k.children); if (!c) break; n = c; }
  return n;
}
function go(node) { location.hash = hashFor(view(), names(node)); } // the hashchange handler applies it
function applyHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const sel = document.getElementById('view');
  const v = [...sel.options].some((o) => o.value === q.get('view')) ? q.get('view') : 'context';
  if (!tree || sel.value !== v) { sel.value = v; rebuildTree(); }
  viewRoot = resolve((q.get('path') || '').split('>').filter(Boolean));
  render();
}
addEventListener('hashchange', applyHash);
document.getElementById('view').onchange = (e) => { location.hash = hashFor(e.target.value, []); };
// Toggles change the tree but not the place: keep the zoom path, without a new history entry.
const retoggle = () => {
  const keep = names(viewRoot);
  rebuildTree(); viewRoot = resolve(keep); render();
  const h = hashFor(view(), names(viewRoot));
  if (location.hash !== h) location.replace(h);
};
for (const id of ['deferred', 'free', 'builtin']) document.getElementById(id).onchange = retoggle;
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(render, 80); });
applyHash();
</script></body></html>`;

writeFileSync(outPath, html);
console.log(outPath);
if (!flag('--no-open')) openInBrowser(outPath);

// Open with the OS default handler; if that fails, the printed path is enough.
function openInBrowser(file) {
  // Without a display, xdg-open fails silently (or grabs a terminal browser), so say why nothing opened.
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    process.stderr.write('No display found; open the file above in a browser.\n');
    return;
  }
  const cmd = { darwin: 'open', win32: 'explorer.exe' }[process.platform] ?? 'xdg-open';
  const child = spawn(cmd, [file], { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write(`Could not start ${cmd}; open the file above in a browser.\n`));
  child.unref();
}
