#!/usr/bin/env node
// Render the context window of a Claude Code session as a SequoiaView-style cushion treemap.
//
//   node context-treemap.mjs                 # inside Claude Code: this session as it is now; the fixed categories come from
//                                            # the session's latest /context output, or else from `claude -p /context`
//   node context-treemap.mjs ctx.md          # a saved /context markdown dump
//   claude -p /context | node context-treemap.mjs -
//   options: -o <file.html>          output path (default: $TMPDIR/context-treemap.html)
//            --history project|all|none  transcripts to scan for skills and servers never used (default: project = cwd)
//            --days <n>               only transcripts from the last n days
//            --fresh                  ignore the session's /context output; always run `claude -p /context`
//            --no-open                don't open the browser
//
// The script builds the whole model (treemap nodes, sidebar sections, header); the page only draws it.
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// ---------- options ----------
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days'];
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o', join(tmpdir(), 'context-treemap.html')));
const historyScope = opt('--history', 'project');
const days = Number(opt('--days', 0)) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

// ---------- numbers, names, nodes ----------
// Tokens are estimated as ≈ chars/4 for text and ~1.5k per image wherever the API's own counts aren't available.
const estTok = (c) => {
  if (c == null) return 0;
  if (typeof c === 'string') return Math.ceil(c.length / 4);
  if (Array.isArray(c)) return c.reduce((s, b) => s + estTok(b), 0);
  if (c.type === 'text') return estTok(c.text);
  if (c.type === 'image') return 1500;
  if (c.type === 'tool_reference') return 0;
  return Math.ceil(JSON.stringify(c).length / 4);
};
// "17.7k" / "~1,234" / "2.1m" -> number
const num = (s) => {
  const m = String(s).replace(/[~,\s]/g, '').match(/^([\d.]+)([km]?)/i);
  return m ? Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1)) : 0;
};
const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n)));
const sum = (xs, f = (x) => x.value) => xs.reduce((s, x) => s + f(x), 0);
const sumLeaves = (nodes) => nodes.reduce((s, n) => s + (n.children ? sumLeaves(n.children) : n.value), 0);
const serverLabel = (name) => name.replace(/^claude_ai_/, 'claude.ai › ');
// Scale the leaves under `nodes` so they add up to `total`: a tile then always matches the category total it stands for.
function scaleTo(nodes, total) {
  const s = sumLeaves(nodes);
  if (!s || Math.abs(s - total) < 1) return nodes;
  const walk = (n) => (n.children ? { ...n, children: n.children.map(walk) } : { ...n, value: Math.round(n.value * total / s) });
  return nodes.map(walk);
}

// The skill a Skill tool call invoked, if any: those calls are split per skill.
const skillOf = (b) => (b.name === 'Skill' && b.input?.skill) || undefined;
const SKILLS_GROUP = 'skills';
// Group and name of a tool: "mcp__server__tool" -> [server, tool]; a skill call -> ["skills", skill]; else built-in.
function toolGroup(name, skill) {
  if (skill) return [SKILLS_GROUP, skill];
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? [m[1], m[2]] : ['built-in', name];
}
// Rows carrying a `group` -> [{ name: group, children: rows }], in first-seen order.
function byGroup(rows) {
  const groups = new Map();
  for (const { group, ...row } of rows) (groups.get(group) ?? groups.set(group, []).get(group)).push(row);
  return [...groups].map(([name, children]) => ({ name, children }));
}

// ---------- transcripts ----------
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
function sessionTranscript() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id || !existsSync(projectsRoot)) return null;
  const local = join(projectDir(process.cwd()), id + '.jsonl');
  if (existsSync(local)) return local;
  for (const d of readdirSync(projectsRoot)) { const p = join(projectsRoot, d, id + '.jsonl'); if (existsSync(p)) return p; }
  return null;
}
function readEntries(file) {
  const entries = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  return entries;
}
const contentOf = (o) => (o.isSidechain || !Array.isArray(o.message?.content) ? [] : o.message.content);
const isContextOutput = (o) => o.type === 'user' && typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage');
// Names of the tools a ToolSearch result loaded (their full definitions join the context).
const loadedBy = (b) => (b.type === 'tool_result' && Array.isArray(b.content)
  ? b.content.filter((x) => x.type === 'tool_reference' && x.tool_name).map((x) => x.tool_name) : []);
// Attachments that are records for Claude Code itself rather than text sent to the model.
const INTERNAL_ATTACHMENTS = new Set(['prompt_snapshot', 'deferred_tools_record']);
// Index just after the last compaction: everything earlier is no longer in context.
const contextStart = (entries) => entries.findLastIndex((o) => o.type === 'system' && o.subtype === 'compact_boundary') + 1;

// ---------- the session's messages ----------
// Both splits return { exact, buckets, tools, loaded } where `tools` is server -> tool groups of calls and
// `loaded` maps each tool ToolSearch loaded to { at: entry index, value: tokens, or null if unknown }.
const BUCKETS = ['Your messages & commands', "Claude's replies", 'Thinking', 'Images', 'System reminders & attachments'];
const [YOU, REPLIES, THINKING, IMAGES, REMINDERS] = BUCKETS;

// Exact split from the usage the API reports with every reply:
//   context(first reply) + every reply's output + every step's new input = context(last reply)
// so the first reply's context is the baseline, each reply's output_tokens is what it added (thinking included,
// as earlier thinking stays in context), and context(n) - context(n-1) - output(n-1) is what arrived in between.
// Only the split inside one reply or one step is estimated, in proportion to ≈ chars/4.
function exactSplit(entries, start) {
  const ctx = (u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  // API calls in order, each with the blocks it produced and the items that arrived before it.
  // One reply can span several entries (one per content block) that share a message id.
  const calls = [], byId = new Map();
  let gap = [];
  for (let i = start; i < entries.length; i++) {
    const o = entries[i];
    if (o.isSidechain) continue;
    if (o.type === 'assistant' && o.message?.usage) {
      const id = o.message.id ?? 'entry' + i;
      if (!byId.has(id)) { byId.set(id, { time: o.timestamp, blocks: [], before: gap }); calls.push(byId.get(id)); gap = []; }
      const c = byId.get(id);
      c.usage = o.message.usage; // the last entry of a reply carries its final usage
      c.blocks.push(...contentOf(o));
    } else if (o.type === 'user') {
      const c = o.message?.content;
      if (typeof c === 'string') gap.push({ bucket: YOU, w: estTok(c) });
      else for (const b of contentOf(o)) {
        if (b.type === 'tool_result') gap.push({ result: b.tool_use_id, w: estTok(b.content), loads: loadedBy(b), at: i });
        else if (b.type === 'text') gap.push({ bucket: YOU, w: estTok(b.text) });
        else if (b.type === 'image') gap.push({ bucket: IMAGES, w: 1500 });
      }
    } else if (o.type === 'attachment' && !INTERNAL_ATTACHMENTS.has(o.attachment?.type)) {
      gap.push({ bucket: REMINDERS, w: estTok(JSON.stringify(o.attachment ?? {})) });
    }
  }
  if (!calls.length) return null;
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const toolCalls = new Map(), loaded = new Map();
  const call = (id) => toolCalls.get(id) ?? toolCalls.set(id, { input: 0, result: 0 }).get(id);
  // Share `total` over items in proportion to their weights; with no weights it goes to `fallback`.
  const share = (items, total, give, fallback) => {
    const w = sum(items, (x) => x.w);
    if (!w) fallback(total);
    else for (const x of items) give(x, total * x.w / w);
  };
  calls.forEach((c, k) => {
    // What arrived before this reply (the first reply's context is the baseline).
    if (k > 0) {
      const prev = calls[k - 1], d = Math.max(0, ctx(c.usage) - ctx(prev.usage) - (prev.usage.output_tokens ?? 0));
      const loads = c.before.flatMap((x) => (x.loads ?? []).map((name) => ({ name, at: x.at })));
      let rest = d;
      if (loads.length) { // tool definitions have no text in the transcript: they get what the text doesn't explain
        const extra = Math.max(0, d - sum(c.before, (x) => x.w));
        for (const { name, at } of loads) loaded.set(name, { at, value: (loaded.get(name)?.value ?? 0) + extra / loads.length });
        rest = d - extra;
      }
      share(c.before, rest, (x, v) => { if (x.result) call(x.result).result += v; else buckets[x.bucket] += v; }, (v) => { buckets[REMINDERS] += v; });
    }
    // What this reply added: its thinking exactly, the rest split over its text and tool inputs.
    const out = c.usage.output_tokens ?? 0, think = Math.min(out, c.usage.output_tokens_details?.thinking_tokens ?? 0);
    buckets[THINKING] += think;
    const items = [];
    for (const b of c.blocks) {
      if (b.type === 'text') items.push({ bucket: REPLIES, w: estTok(b.text) });
      else if (b.type === 'tool_use') {
        Object.assign(call(b.id), { name: b.name, skill: skillOf(b) });
        items.push({ id: b.id, w: estTok(JSON.stringify(b.input ?? {})) });
      } else if (!think && b.type === 'thinking') items.push({ bucket: THINKING, w: estTok(b.thinking) });
    }
    share(items, out - think, (x, v) => { if (x.id) call(x.id).input += v; else buckets[x.bucket] += v; }, (v) => { buckets[REPLIES] += v; });
  });
  const last = calls.at(-1);
  return {
    exact: true,
    baseline: ctx(calls[0].usage),
    total: ctx(last.usage) + (last.usage.output_tokens ?? 0),
    time: last.time,
    buckets, tools: groupCalls(toolCalls), loaded,
  };
}

// Estimated split from the text alone, for transcripts without usage figures.
function estimateSplit(entries, start) {
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const calls = new Map(), loaded = new Map();
  for (let i = start; i < entries.length; i++) {
    const o = entries[i];
    if (o.isSidechain) continue;
    if (o.type === 'attachment' && !INTERNAL_ATTACHMENTS.has(o.attachment?.type)) { buckets[REMINDERS] += estTok(JSON.stringify(o.attachment ?? {})); continue; }
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const textKey = o.type === 'user' ? YOU : REPLIES;
    const c = o.message?.content;
    if (typeof c === 'string') { buckets[textKey] += estTok(c); continue; }
    for (const b of contentOf(o)) {
      if (b.type === 'tool_use') { Object.assign(call(calls, b.id), { name: b.name, skill: skillOf(b), input: estTok(JSON.stringify(b.input ?? {})) }); continue; }
      if (b.type === 'tool_result') {
        call(calls, b.tool_use_id).result = estTok(b.content);
        for (const name of loadedBy(b)) loaded.set(name, { at: i, value: null }); // sized from /context later
        continue;
      }
      if (b.type === 'text') buckets[textKey] += estTok(b.text);
      else if (b.type === 'thinking') buckets[THINKING] += estTok(b.thinking);
      else if (b.type === 'redacted_thinking') buckets[THINKING] += estTok(b.data);
      else if (b.type === 'image') buckets[IMAGES] += 1500;
    }
  }
  const last = entries.findLast((o) => o.timestamp);
  return { exact: false, time: last?.timestamp, buckets, tools: groupCalls(calls), loaded };
}
const call = (calls, id) => calls.get(id) ?? calls.set(id, {}).get(id);

// Aggregate calls ({ name, skill, input, result }) into server -> tool groups.
function groupCalls(calls) {
  const tools = new Map();
  for (const c of calls.values()) {
    if (!c.name) continue;
    const full = c.skill ? 'Skill › ' + c.skill : c.name;
    if (!tools.has(full)) { const [group, name] = toolGroup(c.name, c.skill); tools.set(full, { group, name, full, calls: 0, input: 0, result: 0, max: 0 }); }
    const t = tools.get(full), input = Math.round(c.input ?? 0), result = Math.round(c.result ?? 0);
    t.calls++; t.input += input; t.result += result; t.max = Math.max(t.max, input + result);
  }
  return byGroup([...tools.values()].map((t) => ({ ...t, value: t.input + t.result })));
}

function liveSession(entries) {
  const start = contextStart(entries);
  const split = exactSplit(entries, start) ?? estimateSplit(entries, start);
  for (const k in split.buckets) split.buckets[k] = Math.round(split.buckets[k]);
  return split;
}

// ---------- /context: read, parse, normalize ----------
let md, source, entries = null, snapshotAt = -1; // snapshotAt: index of the /context output in this session's transcript
if (input === '-') { md = readFileSync(0, 'utf8'); source = 'stdin'; }
else if (input) { md = readFileSync(input, 'utf8'); source = 'file'; }
else {
  const file = sessionTranscript();
  entries = file ? readEntries(file) : null;
  snapshotAt = entries && !flag('--fresh') ? entries.findLastIndex(isContextOutput) : -1;
  if (snapshotAt >= 0) { md = entries[snapshotAt].message.content; source = 'session'; }
  else {
    process.stderr.write('Running `claude -p /context` for the fixed categories …\n');
    const opts = { encoding: 'utf8', maxBuffer: 64 << 20 };
    // On Windows an npm-installed `claude` is a .cmd shim, which only starts through a shell.
    // A single command string avoids Node's DEP0190 warning for args combined with `shell`.
    md = process.platform === 'win32' ? execSync('claude -p /context', opts) : execFileSync('claude', ['-p', '/context'], opts);
    source = 'fresh';
  }
}

// Markdown -> { meta: { Model, Tokens, … }, tables: { [section]: { headers, rows, more } } }.
// Interactive /context cuts long tables short with an "and N more" row; it becomes `more: { count, value }`.
function parseContext(text) {
  const tables = {}, meta = {};
  let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const h = line.match(/^#{2,4}\s+(.*)/);
    if (h) { section = h[1].trim(); continue; }
    const kv = line.match(/^\*\*(.+?):\*\*\s*(.*)$/);
    if (kv) { meta[kv[1]] = kv[2].trim(); continue; }
    if (!line.startsWith('|') || !section) continue;
    const cells = line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    const t = (tables[section] ??= { headers: null, rows: [], more: null });
    if (!t.headers) { t.headers = cells; t.tokens = cells.find((c) => /tokens/i.test(c)); continue; }
    const row = Object.fromEntries(t.headers.map((k, i) => [k, cells[i] ?? '']));
    const more = cells[0].match(/^and (\d+) more$/);
    if (more) t.more = { count: Number(more[1]), value: num(row[t.tokens] ?? '') };
    else t.rows.push(row);
  }
  return { meta, tables };
}
const { meta, tables } = parseContext(md);
if (!tables['Estimated usage by category']) {
  console.error('Could not find the "Estimated usage by category" table in the input.');
  process.exit(1);
}
const categories = tables['Estimated usage by category'].rows.map((r) => ({ name: r.Category, value: num(r.Tokens) }));
const categoryValue = (name) => categories.find((c) => c.name === name)?.value ?? 0;
const windowSize = num(String(meta.Tokens ?? '').split('/')[1] ?? ''); // "Tokens: 17.7k / 400k (4%)"

// A detail table as groups of leaves; the "and N more" remainder becomes one more leaf, flagged `unlisted`.
function grouped(table, groupKey, nameKey, label = (s) => s) {
  if (!table) return [];
  const groups = byGroup(table.rows.map((r) => ({ group: r[groupKey] || 'other', name: label(r[nameKey]), full: r[nameKey], value: num(r[table.tokens]) })));
  if (table.more) groups.push({ name: 'not listed', children: [{ name: table.more.count + ' more', value: table.more.value, unlisted: true }] });
  return groups;
}
const skills = grouped(tables['Skills'], 'Source', 'Skill');
const memory = grouped(tables['Memory Files'], 'Type', 'Path', (p) => p.split('/').slice(-2).join('/'));
const agents = grouped(tables['Custom Agents'], 'Source', 'Agent Type');

// MCP servers, each as { name, loaded: tools, deferred: { tools, count, value } }, the same for both /context formats:
// - interactive /context lists the loaded tools and only counts the deferred ones per server ("Other MCP tools, by
//   server"), so `deferred.tools` is empty and `count`/`value` come from that table;
// - `claude -p /context` lists every tool in one table (`listsAll`) and can't say which are loaded; with deferral on,
//   almost all are deferred (its loaded MCP total is usually tiny), so they are all treated as deferred (`guessed`).
function mcpModel() {
  const toolsTable = tables['MCP Tools'], deferredTable = tables['Other MCP tools, by server'];
  const listsAll = !deferredTable, guessed = listsAll && categoryValue('MCP tools (deferred)') > 0;
  const servers = new Map();
  const server = (name) => servers.get(name) ?? servers.set(name, { name, loaded: [], deferred: { tools: [], count: 0, value: 0 } }).get(name);
  for (const r of toolsTable?.rows ?? []) {
    const s = server(r.Server || 'other'), tool = { name: r.Tool.replace(/^mcp__.+?__/, ''), full: r.Tool, value: num(r[toolsTable.tokens]) };
    if (!guessed) s.loaded.push(tool);
    else { s.deferred.tools.push(tool); s.deferred.count++; s.deferred.value += tool.value; }
  }
  for (const r of deferredTable?.rows ?? []) {
    const s = server(r.Server || 'other');
    s.deferred.count = Number(r.Tools) || 0; s.deferred.value = num(r[deferredTable.tokens]);
  }
  return {
    listsAll, guessed, servers: [...servers.values()],
    moreTools: toolsTable?.more ?? null, moreServers: deferredTable?.more ?? null,
  };
}
const mcp = mcpModel();
const listedTools = (s) => [...s.loaded, ...s.deferred.tools]; // every tool /context names, with its schema size
const mcpTools = mcp.servers.flatMap(listedTools);
const toolSize = new Map(mcpTools.map((t) => [t.full, t.value]));
const loadedTools = new Set(mcp.servers.flatMap((s) => s.loaded.map((t) => t.full)));

// What each MCP server costs every session, as opposed to what its full schemas would cost if loaded.
// A deferred tool is in context only as its name (mcp__server__tool) until ToolSearch loads it.
// Server instructions are always in context too, but /context reports them only as one total.
function serverCosts() {
  const nameTok = (full) => estTok(full) + 1;
  const AVG_TOOL_NAME = 20; // chars after "mcp__server__", for the deferred tools interactive /context only counts
  return mcp.servers.map((s) => ({
    name: s.name, loaded: s.loaded.length, deferred: s.deferred.count,
    value: sum(s.loaded) + sum(s.deferred.tools, (t) => nameTok(t.full))
      + (s.deferred.count - s.deferred.tools.length) * nameTok('mcp__' + s.name + '__' + 'x'.repeat(AVG_TOOL_NAME)),
    full: sum(s.loaded) + s.deferred.value,
  }));
}

// ---------- past sessions: which tools, skills and slash commands were used ----------
function scanHistory(scope) {
  if (scope === 'none' || !existsSync(projectsRoot)) return null;
  const dirs = scope === 'all' ? readdirSync(projectsRoot).map((d) => join(projectsRoot, d)) : [projectDir(process.cwd())];
  const since = days ? Date.now() - days * 864e5 : 0;
  const sessions = new Set(), groups = new Set(), skillCalls = new Map(), commands = new Map();
  const count = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const d of dirs) {
    if (!existsSync(d) || !statSync(d).isDirectory()) continue;
    for (const f of jsonlFiles(d)) {
      if (since && statSync(f).mtimeMs < since) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        const isCommand = line.includes('<command-name>');
        if (!isCommand && !line.includes('"tool_use"')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (since && o.timestamp && Date.parse(o.timestamp) < since) continue;
        if (isCommand && o.type === 'user') {
          const text = typeof o.message?.content === 'string' ? o.message.content : JSON.stringify(o.message?.content ?? '');
          const cm = text.match(/<command-name>\/?([^<]+)<\/command-name>/);
          if (cm) count(commands, cm[1]);
        }
        if (o.type !== 'assistant') continue;
        for (const b of contentOf(o)) {
          if (b.type !== 'tool_use') continue;
          const skill = skillOf(b);
          groups.add(toolGroup(b.name, skill)[0]);
          if (skill) count(skillCalls, skill);
          sessions.add(o.sessionId);
        }
      }
    }
  }
  return { scope, days, sessions: sessions.size, groups, skillCalls, commands };
}

// Skills and MCP servers in context now that the scanned transcripts never used.
// Skill names differ by where they appear ("docs" in /context, "anthropic-skills:docs" in a call), so match on the part after the last colon.
function findUnused(history) {
  const bare = (s) => s.split(':').pop();
  const listed = skills.flatMap((g) => g.children.filter((c) => !c.unlisted).map((c) => ({ ...c, source: g.name })));
  const isSkill = new Set(listed.map((c) => bare(c.name)));
  const fired = new Map(); // bare skill name -> times invoked (Skill tool + slash command)
  const add = (name, n) => fired.set(bare(name), (fired.get(bare(name)) ?? 0) + n);
  for (const [name, n] of history.skillCalls) add(name, n);
  for (const [name, n] of history.commands) if (isSkill.has(bare(name))) add(name, n);
  return {
    fired: [...fired].map(([name, uses]) => ({ name, uses })),
    skills: listed.filter((c) => !fired.has(bare(c.name))),
    servers: serverCosts().filter((s) => !history.groups.has(s.name)),
    unlistedSkills: tables['Skills']?.more?.count ?? 0,
    unlistedServers: mcp.moreServers?.count ?? 0,
  };
}

// ---------- the page model ----------
const NOTES = {
  loaded: 'Tools whose full schema is in context.',
  loadedUnknown: 'Tools whose full schema is in context. This /context output does not list them; enable "deferred tool schemas" for per-tool sizes.',
  deferred: 'Only tool names are in context. Sizes are what each server would cost if all its tools were loaded.',
  messagesExact: "This conversation since its first reply. Totals per reply and per step are the API's own token counts; only the split within a step is estimated.",
  messagesEstimated: 'This conversation now, since the last compaction. Estimated from the transcript (≈ chars/4).',
  toolsLoadedExact: 'Full definitions of tools that ToolSearch loaded: what the context grew by beyond the text that arrived with them.',
  toolsLoadedEstimated: 'Full definitions of tools that ToolSearch loaded, sized from /context.',
  atStart: 'Part of the context at the first reply that the /context categories do not explain: the first prompt, system reminders and listings, a summary of earlier conversation after compaction, and differences between this session and the /context snapshot.',
};

// The categories as they stand now. With exact figures, the first reply's context is the baseline and /context's fixed
// categories are fitted inside it, with what they don't explain as "Other at start"; Messages and the tools loaded since
// add up exactly to the last reply's context. Deferred categories are not part of the window total, and the
// autocompact buffer is reserved, not used.
function liveCategories(live) {
  const loaded = [...live.loaded].map(([full, l]) => ({ full, at: l.at, value: Math.round(l.value ?? toolSize.get(full) ?? 0) })).filter((t) => t.value);
  // "Tools loaded this session" holds everything ToolSearch loaded since the last compaction, whenever /context ran.
  // A /context run in this session already counts the tools loaded before it under MCP tools, so they are taken out
  // there: they were not in context at the first reply, so leaving them in would inflate the fixed categories past the
  // baseline (shrinking "Other at start") and count them twice.
  const counted = new Set(loaded.filter((t) => t.at < snapshotAt && loadedTools.has(t.full)).map((t) => t.full));
  const cats = categories.map((c) => (c.name === 'MCP tools' ? { ...c, value: Math.max(0, c.value - sum([...counted], (f) => toolSize.get(f))) } : c));
  const isFixed = (c) => !/deferred/i.test(c.name) && !['Messages', 'Free space', 'Autocompact buffer'].includes(c.name);
  const fixed = sum(cats.filter(isFixed)), loadedTotal = sum(loaded);
  const parts = messageParts(live), msgs = sumLeaves(parts);
  const k = live.exact && fixed > live.baseline ? live.baseline / fixed : 1; // fixed parts can't exceed the baseline
  const atStart = live.exact ? Math.max(0, live.baseline - fixed) : 0;
  const used = live.exact ? live.total : fixed + loadedTotal + msgs;
  const out = [];
  for (const c of cats) {
    if (c.name === 'Messages') {
      if (atStart) out.push({ name: 'Other at start', value: atStart });
      out.push({ ...c, value: msgs, parts });
      if (loadedTotal) out.push({ name: 'Tools loaded this session', value: loadedTotal, loaded });
    } else if (c.name === 'Free space') out.push({ ...c, value: Math.max(0, windowSize - used - categoryValue('Autocompact buffer')) });
    else out.push(isFixed(c) && k !== 1 ? { ...c, value: Math.round(c.value * k) } : c);
  }
  return { cats: out, used, counted };
}
function messageParts(live) {
  return [...Object.entries(live.buckets).map(([name, value]) => ({ name, value })),
    { name: 'Tool calls', children: live.tools, note: 'Inputs and results of tool calls in this conversation.' }];
}

// One treemap node per category; `deferred` and `empty` nodes are hidden until their toggle is on.
function categoryNode(c, live, counted) {
  const n = c.name, node = { name: n, value: c.value };
  const withChildren = (children, extra) => (children.length ? { ...node, ...extra, children: scaleTo(children, c.value) } : { ...node, ...extra });
  if (/deferred/i.test(n)) node.deferred = true;
  if (n === 'Free space' || n === 'Autocompact buffer') node.empty = true;
  switch (n) {
    case 'MCP tools': {
      const servers = mcp.servers.map((s) => ({ name: s.name, children: s.loaded.filter((t) => !counted.has(t.full)) }))
        .filter((s) => s.children.length);
      if (mcp.moreTools && !mcp.listsAll) servers.push({ name: 'not listed', children: [{ name: mcp.moreTools.count + ' more', value: mcp.moreTools.value }] });
      return withChildren(servers, { name: 'MCP tools (loaded)', note: mcp.listsAll ? NOTES.loadedUnknown : NOTES.loaded });
    }
    case 'MCP tools (deferred)': {
      // Per tool where /context lists the deferred tools, else one tile per server.
      const servers = mcp.servers.filter((s) => s.deferred.count).map((s) => (s.deferred.tools.length
        ? { name: s.name, children: s.deferred.tools }
        : { name: s.name + ' · ' + s.deferred.count + ' tools', value: s.deferred.value }));
      return withChildren(servers, { note: NOTES.deferred });
    }
    case 'Messages':
      return c.parts ? { ...node, children: c.parts, note: live.exact ? NOTES.messagesExact : NOTES.messagesEstimated } : node;
    case 'Tools loaded this session':
      return { ...node, children: byGroup(c.loaded.map((t) => { const [group, name] = toolGroup(t.full); return { group, name, full: t.full, value: t.value }; })),
        note: live.exact ? NOTES.toolsLoadedExact : NOTES.toolsLoadedEstimated };
    case 'Other at start': return { ...node, note: NOTES.atStart };
    case 'Skills': return withChildren(skills);
    case 'Memory files': return withChildren(memory);
    case 'Custom agents': return withChildren(agents);
    default: return node;
  }
}

// Sidebar sections: { title, hue, note, rows: [{ name, title, value }] }.
function sidebarSections(cats, live, history) {
  const byValue = (a, b) => b.value - a.value;
  const sections = [];
  const add = (title, hue, rows, note) => { if (rows.length) sections.push({ title, hue, note, rows }); };
  add('Categories', 210, cats.filter((c) => c.value > 0).map((c) => ({ name: c.name, value: c.value })));
  if (live) {
    const rows = messageParts(live).flatMap((m) => (m.children
      ? m.children.map((g) => ({ name: 'Tool calls › ' + serverLabel(g.name), title: g.name, value: sumLeaves(g.children) })) : [m])).sort(byValue);
    add('Messages', 330, rows, live.exact
      ? "From the API's token counts per reply: exact per step, split within a step by ≈ chars/4. The total is the exact context of the last reply."
      : 'Estimated from the transcript (≈ chars/4); it has no usage figures yet.');
  }
  const servers = mcp.servers.map((s) => ({ s, tools: listedTools(s) })).filter((x) => x.tools.length)
    .map(({ s, tools }) => ({ name: serverLabel(s.name) + '  ·  ' + tools.length + ' tools', title: s.name, value: sum(tools) })).sort(byValue);
  const tools = mcpTools.map((t) => ({ name: t.name + '  (' + t.full.match(/^mcp__(.+?)__/)?.[1]?.replace(/^claude_ai_/, '') + ')', title: t.full, value: t.value }))
    .sort(byValue).slice(0, 20);
  if (mcp.listsAll) {
    add('MCP tool schemas by server', 12, servers, 'Full schema size per server, including deferred tools. A deferred tool costs only its name until ToolSearch loads it, so removing a server saves far less than this suggests; its server instructions are always in context.');
    add('Heaviest MCP tool schemas', 12, tools);
  } else {
    add('Loaded MCP tools by server', 12, servers, 'Full schemas currently in context.');
    add('Heaviest loaded MCP tools', 12, tools);
    add('Deferred MCP servers', 24, mcp.servers.filter((s) => s.deferred.count)
      .map((s) => ({ name: serverLabel(s.name) + '  ·  ' + s.deferred.count + ' tools', title: s.name, value: s.deferred.value })).sort(byValue),
    'Cost if every tool were loaded. Only the names are in context now, so removing one saves little; its server instructions are always in context.');
  }
  add('Heaviest skills', 55, skills.flatMap((g) => g.children.filter((c) => !c.unlisted)).sort(byValue).slice(0, 12));
  if (history) sections.push(...usageSections(history, findUnused(history)));
  return sections;
}
function usageSections(history, u) {
  const scope = 'in ' + history.sessions + ' sessions (' + history.scope + (history.days ? ', last ' + history.days + ' days' : '') + ')';
  const hint = history.scope === 'all' ? '' : ' Skills and servers used only in other projects show up here; try --history all.';
  const byValue = (a, b) => b.value - a.value;
  const sections = [
    { title: 'Skills fired', hue: 55, note: 'Times each skill was invoked, by Claude or as a slash command.',
      rows: u.fired.map((s) => ({ name: s.name, value: s.uses })).sort(byValue) },
    { title: 'Never fired: skills', hue: 55,
      note: 'Loaded skills not invoked ' + scope + '. Size is what each costs in the skill listing of every session.' + hint
        + (u.unlistedSkills ? ' ' + u.unlistedSkills + ' more skills were not listed by /context and could not be checked; run with --fresh for the full list.' : ''),
      rows: u.skills.map((s) => ({ name: s.name + '  ·  ' + s.source, title: s.name, value: s.value })).sort(byValue) },
    { title: 'Never called: MCP servers', hue: 12,
      note: 'Connected servers with no tool calls ' + scope + '. Size is the estimated cost per session: full schemas of loaded tools plus the names of deferred tools'
        + (mcp.guessed ? ' (this /context output does not say which tools are loaded, so all are counted as deferred)' : '')
        + '. Server instructions are always in context too, but /context only reports them as one total. Hover for the cost if every tool were loaded.' + hint
        + (u.unlistedServers ? ' ' + u.unlistedServers + ' more servers were not listed by /context and could not be checked.' : ''),
      rows: u.servers.map((s) => ({
        name: serverLabel(s.name) + '  ·  ' + (s.loaded + s.deferred) + ' tools',
        title: s.name + ': ≈' + fmt(s.value) + ' per session (' + s.loaded + ' loaded, ' + s.deferred + ' deferred); ' + fmt(s.full) + ' if all tools were loaded',
        value: s.value })).sort(byValue) },
  ].filter((s) => s.rows.length);
  if (!u.skills.length && !u.servers.length && !u.unlistedSkills && !u.unlistedServers) sections.push({ note: 'Every loaded skill and MCP server was used ' + scope + '.', rows: [] });
  return sections;
}

const live = entries ? liveSession(entries) : null;
entries = null; // the transcript can be large; only the summaries are needed from here
const history = scanHistory(historyScope);
const { cats, used, counted } = live ? liveCategories(live) : { cats: categories, counted: new Set() };
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const data = {
  header: live
    ? [meta.Model, (live.exact ? '' : '≈') + fmt(used) + ' / ' + fmt(windowSize) + ' (' + Math.round(100 * used / windowSize) + '%)',
      live.time && (live.exact ? 'exact, last reply at ' : 'estimated, transcript at ') + hhmm(live.time)]
    : [meta.Model, meta.Tokens, source === 'fresh' ? 'fresh session' : 'saved /context output'],
  nodes: cats.map((c) => categoryNode(c, live, counted)),
  sidebar: sidebarSections(cats, live, history),
};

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
</style></head>
<body>
<header>
  <h1>Context usage</h1>
  <span class="stat" id="stat"></span>
  <label><input type="checkbox" id="deferred"> deferred tool schemas</label>
  <label><input type="checkbox" id="free"> free space &amp; buffer</label>
  <span id="crumbs"></span>
</header>
<div id="wrap"><canvas id="c"></canvas></div>
<aside id="side"></aside>
<div id="tip"></div>
<script>
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};
const fmt = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const HUES = { 'System prompt':210, 'System tools':190, 'System tools (deferred)':190, 'MCP tools (loaded)':12, 'MCP tools (deferred)':24,
  'MCP server instructions':35, 'Custom agents':280, 'Memory files':130, 'Skills':55, 'Messages':330, 'Free space':0, 'Autocompact buffer':0,
  'Tools loaded this session':18, 'Other at start':250 };
const hueFor = (name, i) => HUES[name] ?? (i * 47) % 360;

// ---------- tree ----------
function buildTree() {
  const withDeferred = document.getElementById('deferred').checked, withFree = document.getElementById('free').checked;
  const kids = structuredClone(DATA.nodes).filter((n) => (withDeferred || !n.deferred) && (withFree || !n.empty));
  const root = { name: 'context', children: kids };
  const sumOf = (node) => node.children ? (node.value = node.children.reduce((s, c) => s + sumOf(c), 0)) : node.value;
  sumOf(root);
  (function prune(n) { if (n.children) { n.children = n.children.filter((c) => c.value > 0); n.children.forEach(prune); } })(root);
  root.children.forEach((c, i) => { const h = hueFor(c.name, i); (function paint(n, d, hue) { n.hue = hue; n.depth = d; n.children?.forEach((k, j) => { k.parent = n; paint(k, d + 1, d === 1 && k.children ? hue + ((j % 6) - 2.5) * 16 : hue); }); })(c, 1, h); c.parent = root; });
  root.depth = 0;
  return root;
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
  leaves.forEach((lf) => {
    const n = lf.node, sib = n.parent?.children ?? [n], j = sib.indexOf(n);
    const base = n.empty ? [0.22, 0.24, 0.28] : hsl(n.hue, 62, 46 + ((j * 7) % 18) - 6);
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
    ctx.fillText(clip(lf.node.name, lf.w - 8 * dpr), lf.x + 4 * dpr, lf.y + 4 * dpr);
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

// ---------- header and sidebar ----------
document.getElementById('stat').textContent = DATA.header.filter(Boolean).join(' · ');
document.getElementById('side').innerHTML = DATA.sidebar.map((s) => {
  const mx = Math.max(...s.rows.map((r) => r.value));
  return (s.title ? '<h2>' + esc(s.title) + '</h2>' : '') + (s.note ? '<p class="note">' + esc(s.note) + '</p>' : '') + s.rows.map((r) =>
    '<div class="row"><span class="n" title="' + esc(r.title || r.name) + '">' + esc(r.name) + '</span><span class="v">' + fmt(r.value) + '</span>'
    + '<div class="bar"><i style="width:' + (100 * r.value / mx) + '%;background:hsl(' + s.hue + ' 60% 55%)"></i></div></div>').join('');
}).join('');

// ---------- browser history: the URL hash holds the zoom path ----------
// (location.hash rather than pushState, so back/forward and deep links also work on file:// pages)
const names = (n) => path(n).slice(1).map((c) => c.name);
const hashFor = (p) => (p.length ? '#' + new URLSearchParams({ path: p.join('>') }) : '#');
function resolve(p) { // deepest node along the named path that still exists
  let n = tree;
  for (const name of p) { const c = n.children?.find((k) => k.name === name && k.children); if (!c) break; n = c; }
  return n;
}
function go(node) { location.hash = hashFor(names(node)); } // the hashchange handler applies it
function applyHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  tree ??= buildTree();
  viewRoot = resolve((q.get('path') || '').split('>').filter(Boolean));
  render();
}
addEventListener('hashchange', applyHash);
// Toggles change the tree but not the place: keep the zoom path, without a new history entry.
const retoggle = () => {
  const keep = names(viewRoot);
  tree = buildTree(); viewRoot = resolve(keep); render();
  const h = hashFor(names(viewRoot));
  if ((location.hash || '#') !== h) location.replace(h);
};
for (const id of ['deferred', 'free']) document.getElementById(id).onchange = retoggle;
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
