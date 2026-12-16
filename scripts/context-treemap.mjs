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
//            --serve                  keep the page live (the default inside a session, without -o or a dump): a
//                                     background server on 127.0.0.1 watches this session's transcript and pushes every
//                                     change to the page (SSE); prints its URL and returns
//            --static                 write a static page even inside a session
//            --stop                   stop this session's live server
//            --editor <name>          editor that skill folders open in: vscode, cursor, windsurf, zed, … or none
//                                     (default: from $VISUAL or $EDITOR)
//
// The script builds the whole model (treemap nodes, sidebar sections, header); the page only draws it.
import { exec, execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { byGroup, byValue, estTok, fmt, num, scaleTo, serverId, serverLabel, serverRef, skillOf, sum, sumLeaves, toolGroup } from './lib/util.mjs';
import { INTERNAL_ATTACHMENTS, contentOf, contextStart, isContextOutput, loadedBy, readEntries, sessionTranscript, transcriptChain } from './lib/transcript.mjs';
import { addSkillDetails, bareSkill } from './lib/skills.mjs';
import { scanHistory } from './lib/history.mjs';
import { sourceHash, sourceStamp } from './lib/version.mjs';

// ---------- options ----------
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days', '--editor'];
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o', join(tmpdir(), 'context-treemap.html')));
const historyScope = opt('--history', 'project');
const days = Number(opt('--days', 0)) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

// ---------- the session's messages ----------
// A tool call by id, created on first sight: { input, result } in tokens, and where it came from: `use` and `res` (its
// tool_use and tool_result blocks) and `time`.
const call = (calls, id) => calls.get(id) ?? calls.set(id, { input: 0, result: 0 }).get(id);
// Both splits return { exact, buckets, tools, loaded } where `tools` is server -> tool groups of calls and
// `loaded` maps each tool ToolSearch loaded to { at: entry index, value: tokens, or null if unknown }.
const BUCKETS = ['Your messages & commands', "Claude's replies", 'Thinking', 'Images', 'System reminders & attachments'];
const [YOU, REPLIES, THINKING, IMAGES, REMINDERS] = BUCKETS;

// What one transcript entry put into context, as items weighted ≈ chars/4; both splits share these rules.
// An item is { bucket, w } for text, thinking, images and attachments; { id, w } for a tool call's
// input; { result, w, loads } for a tool result (`loads`: the tools a ToolSearch result loaded); or, for an
// attachment that carries a listing, { bucket, late, w } and { surfaced, w } (see lateItems). Every item also says
// where it came from: `at` (the entry index), `time`, and `block` (the content block) or `attachment`.
function itemsOf(o, i) {
  if (o.isSidechain) return [];
  const src = { at: i, time: o.timestamp };
  if (o.type === 'attachment') {
    const a = o.attachment ?? {};
    if (INTERNAL_ATTACHMENTS.has(a.type)) return [];
    return (lateItems(a) ?? [{ bucket: REMINDERS, w: estTok(JSON.stringify(a)) }]).map((x) => ({ ...x, ...src, attachment: a }));
  }
  if (o.type !== 'user' && o.type !== 'assistant') return [];
  const text = o.type === 'user' ? YOU : REPLIES, c = o.message?.content;
  if (typeof c === 'string') return [{ bucket: text, w: estTok(c), ...src, block: { type: 'text', text: c } }];
  return contentOf(o).flatMap((b) => {
    const item = (x) => [{ ...x, ...src, block: b }];
    switch (b.type) {
      case 'text': return item({ bucket: text, w: estTok(b.text) });
      case 'image': return item({ bucket: IMAGES, w: estTok(b) });
      case 'thinking': return item({ bucket: THINKING, w: estTok(b.thinking) });
      case 'redacted_thinking': return item({ bucket: THINKING, w: estTok(b.data) });
      case 'tool_use': return item({ id: b.id, w: estTok(JSON.stringify(b.input ?? {})) });
      case 'tool_result': return item({ result: b.tool_use_id, w: estTok(b.content), loads: loadedBy(b) });
      default: return [];
    }
  });
}
// Items by content key ("bucket:<bucket>", "calls:<tool>", "start:<category>"), for the live page's content view.
const fileItem = (items, key, x) => (items.get(key) ?? items.set(key, []).get(key)).push(x);
// Count `v` tokens of a bucket item, and file it with them as its size: the items under a bucket add up to it.
const count = (buckets, filed, x, v) => { buckets[x.bucket] += v; x.v = v; fileItem(filed, 'bucket:' + x.bucket, x); };

// Exact split from the usage the API reports with every reply:
//   context(first reply) + every reply's output + every step's new input = context(last reply)
// so the first reply's context is the baseline, each reply's output_tokens is what it added (thinking included,
// as earlier thinking stays in context), and context(n) - context(n-1) - output(n-1) is what arrived in between.
// Only the split inside one reply or one step is estimated, in proportion to ≈ chars/4.
function exactSplit(entries, start) {
  const ctx = (u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  // API calls in order, each with the items it produced and the items that arrived before it.
  // One reply can span several entries (one per content block) that share a message id.
  // Assistant entries without usage (none from the API) add nothing.
  const calls = [], byId = new Map();
  let gap = [];
  for (let i = start; i < entries.length; i++) {
    const o = entries[i];
    if (o.isSidechain) continue;
    if (o.type === 'assistant' && o.message?.usage) {
      const id = o.message.id ?? 'entry' + i;
      if (!byId.has(id)) { byId.set(id, { time: o.timestamp, items: [], before: gap }); calls.push(byId.get(id)); gap = []; }
      const c = byId.get(id);
      c.usage = o.message.usage; // the last entry of a reply carries its final usage
      c.items.push(...itemsOf(o, i));
    } else if (o.type !== 'assistant') gap.push(...itemsOf(o, i));
  }
  if (!calls.length) return null;
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const toolCalls = new Map(), loaded = new Map(), filed = new Map();
  const give = (x, v) => count(buckets, filed, x, v);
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
      share(c.before, rest, (x, v) => {
        if (x.result) Object.assign(call(toolCalls, x.result), { res: x.block }).result += v;
        else if (x.surfaced) loaded.set(x.surfaced, { at: x.at, value: (loaded.get(x.surfaced)?.value ?? 0) + v });
        else give(x, v); // a listing (`late`) moves to its start category in fitStart
      }, (v) => { buckets[REMINDERS] += v; });
    }
    // What this reply added: its thinking exactly when the API says, the rest split over its other items.
    const out = c.usage.output_tokens ?? 0, think = Math.min(out, c.usage.output_tokens_details?.thinking_tokens ?? 0);
    for (const x of c.items) if (x.id) Object.assign(call(toolCalls, x.id), { use: x.block, time: x.time });
    const isThinking = (x) => x.bucket === THINKING, items = think ? c.items.filter((x) => !isThinking(x)) : c.items;
    if (think) { // over its thinking blocks, equally when they carry no text
      const thinking = c.items.filter(isThinking);
      if (!thinking.length) buckets[THINKING] += think; // none in the transcript: no item to list it under
      else share(thinking, think, give, (v) => thinking.forEach((x) => give(x, v / thinking.length)));
    }
    share(items, out - think, (x, v) => { if (x.id) call(toolCalls, x.id).input += v; else give(x, v); }, (v) => { buckets[REPLIES] += v; });
  });
  const last = calls.at(-1);
  return {
    exact: true,
    baseline: ctx(calls[0].usage),
    total: ctx(last.usage) + (last.usage.output_tokens ?? 0),
    time: last.time,
    buckets, tools: groupCalls(toolCalls, filed), loaded, items: filed,
  };
}

// Estimated split from the text alone, for transcripts without usage figures.
function estimateSplit(entries, start) {
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const calls = new Map(), loaded = new Map(), filed = new Map();
  for (let i = start; i < entries.length; i++) {
    for (const x of itemsOf(entries[i], i)) {
      if (x.id) Object.assign(call(calls, x.id), { use: x.block, time: x.time }).input += x.w;
      else if (x.result) {
        Object.assign(call(calls, x.result), { res: x.block }).result += x.w;
        for (const name of x.loads) loaded.set(name, { at: x.at, value: null }); // sized from /context later
      } else if (x.surfaced) loaded.set(x.surfaced, { at: x.at, value: (loaded.get(x.surfaced)?.value ?? 0) + x.w });
      else count(buckets, filed, x, x.w);
    }
  }
  const last = entries.findLast((o) => o.timestamp);
  return { exact: false, time: last?.timestamp, buckets, tools: groupCalls(calls, filed), loaded, items: filed };
}

// Aggregate calls (see `call`) into server -> tool groups, filing each call under its tool's content key. A Skill call
// is grouped by the skill it names, else a call by its tool's name.
function groupCalls(calls, filed) {
  const tools = new Map();
  for (const c of calls.values()) {
    if (!c.use) continue; // its tool_use is from before the last compaction
    const tool = c.use.name, skill = skillOf(c.use), full = skill ? 'Skill › ' + skill : tool;
    if (!tools.has(full)) {
      const [group, name] = toolGroup(tool, skill);
      tools.set(full, { group, name, full, ref: skill ? 'skill:' + skill : 'tool:' + tool, calls: 0, input: 0, result: 0, max: 0 });
    }
    const t = tools.get(full), input = Math.round(c.input ?? 0), result = Math.round(c.result ?? 0);
    t.calls++; t.input += input; t.result += result; t.max = Math.max(t.max, input + result);
    fileItem(filed, 'calls:' + full, c);
  }
  return byGroup([...tools.values()].map((t) => ({ ...t, value: t.input + t.result })), serverRef);
}

// ---------- the first request ----------
// Claude Code records the API requests it sends: `api-request-shape` holds a system prompt and tool schemas (by
// shapeHash), `api-request-blob` a message (by hash, written only the first time it is sent), and `api-request` names
// its shape and the hashes of its new messages (`tail`). The first main-thread request after the last compaction thus
// says exactly what made up the baseline, which /context (a separate snapshot, often from `claude -p`) only approximates.
function firstRequest(entries, start) {
  const firstReply = entries.findIndex((o, i) => i >= start && o.type === 'assistant' && !o.isSidechain && o.message?.usage);
  const req = entries.slice(start, firstReply < 0 ? undefined : firstReply)
    .find((o) => o.type === 'api-request' && (o.querySource ?? 'repl_main_thread') === 'repl_main_thread');
  if (!req || req.keep) return null; // `keep` > 0: earlier messages carried over, not in `tail`
  const shape = entries.find((o) => o.type === 'api-request-shape' && o.shapeHash === req.shapeHash)?.shape;
  if (!shape) return null;
  const blobs = new Map(entries.filter((o) => o.type === 'api-request-blob').map((o) => [o.hash, o.message]));
  const messages = (req.tail ?? []).map((h) => blobs.get(h));
  const before = entries.slice(start, firstReply < 0 ? undefined : firstReply);
  const summaries = new Set(before.filter((o) => o.isCompactSummary).map((o) => textOf(o.message?.content).trim()));
  // The servers whose instructions Claude Code sent, by display name, including servers without tools.
  const instructionServers = new Set(before.flatMap((o) => (o.attachment?.type === 'mcp_instructions_delta' ? o.attachment.addedNames ?? [] : [])));
  return { shape, messages: messages.filter(Boolean), complete: messages.every(Boolean), summaries, instructionServers, version: req.version, time: req.timestamp };
}
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text ?? '').join('') : '');

// Sections of the system-role message, by the line that opens each; text before the first one is Environment & session.
// The Claude Code version whose request records and section headings the start split was last checked against.
// After a Claude Code update, run the script in a real session; if the split still holds (no "Check the start split"
// warning and a plausible Environment & session), bump this. It only appears in warnings, never raises one itself.
const START_VERIFIED_ON = '2.1.341';
// Each section lists every opener it has had: when Claude Code rewords one, add the new wording and keep the old, so
// transcripts of older versions still split. Note the version that introduced each new opener.
const START_SECTIONS = [
  { name: 'Deferred tool names', openers: [/^The following deferred tools/] },
  { name: 'Tool schemas at start', openers: [/^The following tools just became available/] },
  { name: 'Agent listing', openers: [/^Available agent types/] },
  { name: 'MCP server instructions', openers: [/^# MCP Server Instructions/] },
  { name: 'Skills', openers: [/^The following skills are available/] },
  // Known openers of environment text; generic ones like "# " would also match headings inside server instructions.
  { name: 'Environment & session', openers: [/^# Environment/, /^The following MCP servers are configured but failed/,
    /^<tools-used-before-summary>/, /^While auto mode/, /^Today's date/] },
];
const sectionOf = (line) => START_SECTIONS.find((s) => s.openers.some((re) => re.test(line)))?.name;
const MEMORY_REMINDER = /^<system-reminder>\s*Codebase and user instructions/;
const START_NOTES = {
  'System prompt': 'The system prompt of the first request.',
  'Tool schemas at start': 'Full schemas of the tools sent with every request, built-in and MCP.',
  'Deferred tool names': 'The list of deferred tools ToolSearch can load: only their names are in context.',
  'Agent listing': 'Descriptions of the agent types the Agent tool can start, built-in and custom.',
  'MCP server instructions': 'Instructions the connected MCP servers give the model.',
  'Environment & session': 'Working directory, platform, git status, account and session context, mode instructions and other reminders.',
  'Compaction summary': 'The summary of the earlier conversation that replaced it at the last compaction.',
};
const LATE_NOTE = 'Part of it was sent after the first reply, and is sized like Messages: an exact share of its step.';

// The first request as start categories ({ name, est, leaves, items }), what belongs to Messages (the first prompt,
// as items), and the details of its tools and MCP servers (id -> detail, see startDetails). `items` are what the
// category sent, { text, w, time }, where `text` is a string, the system prompt's blocks, or a tool's schema.
// add(name, text, child) counts a text (null for none) under a category, and adds a leaf to it.
function startParts(req) {
  const parts = new Map(), first = [], details = new Map();
  const add = (name, text, child) => {
    const p = parts.get(name) ?? parts.set(name, { name, est: 0, leaves: [], items: [] }).get(name);
    if (text) { const w = estTok(text); p.est += w; p.items.push({ text, w, time: req.time }); }
    if (child) p.leaves.push(child);
  };
  add('System prompt', req.shape.system);
  for (const t of req.shape.tools ?? []) {
    if (t.defer_loading) continue; // a stub; its name is counted with the deferred tool names
    const [group, name] = toolGroup(t.name), tokens = estTok(t);
    add('Tool schemas at start', t, { group, name, full: t.name, ref: 'tool:' + t.name, value: tokens });
    details.set('tool:' + t.name, { kind: 'tool', name: t.name, server: group, description: t.description, schema: t.input_schema, tokens });
  }
  for (const m of req.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
    for (const b of blocks) {
      const text = b.type === 'text' ? b.text : null;
      if (m.role === 'system' && text != null) splitSections(text, add, details, req.instructionServers);
      else if (text != null && MEMORY_REMINDER.test(text)) add('Memory files', text);
      else if (text != null && text.startsWith('<system-reminder>')) add('Environment & session', text);
      else if (text != null && req.summaries.has(text.trim())) add('Compaction summary', text);
      else first.push({ bucket: b.type === 'image' ? IMAGES : m.role === 'assistant' ? REPLIES : YOU, w: estTok(b), block: b, time: req.time });
    }
  }
  return { parts: [...parts.values()], first, details };
}
// Full tool definitions that joined the context after the first request. Claude Code records those of tools that
// "just became available" in a deferred_tools_delta attachment, and those of tools ToolSearch loaded in a
// deferred_tools_record. A definition the first request already sent is kept.
const surfacedDefinitions = (a) => (a?.type === 'deferred_tools_delta' ? a.surfacedDefinitions ?? [] : []).map((s) => s.definition).filter((t) => t?.name);
const loadedDefinitions = (a) => (a?.type === 'deferred_tools_record' ? a.entries ?? [] : []).filter((t) => t?.name);
function addDefinitions(entries, start, details) {
  for (let i = start; i < entries.length; i++) {
    if (entries[i].isSidechain) continue;
    const a = entries[i].attachment;
    for (const [how, t] of [...surfacedDefinitions(a).map((t) => ['surfaced', t]), ...loadedDefinitions(a).map((t) => ['loaded', t])]) {
      if (details.has('tool:' + t.name) && !details.get('tool:' + t.name).deferred) continue;
      details.set('tool:' + t.name, { kind: 'tool', name: t.name, server: toolGroup(t.name)[0], [how]: true,
        description: t.description, schema: t.input_schema, tokens: estTok(JSON.stringify(t)) });
    }
  }
  return details;
}
// A loaded tool without a recorded definition keeps its deferred line, but is no longer only a name in context.
function markLoaded(loaded, details) {
  for (const name of loaded.keys()) {
    const d = details.get('tool:' + name);
    if (d?.deferred) details.set('tool:' + name, { ...d, loaded: true });
  }
  return details;
}
// Add a detail per MCP server that has tools or instructions, listing its tools in the order they were found.
function serverDetails(details) {
  for (const d of details.values()) if (d.kind === 'server') d.tools = [];
  for (const t of [...details.values()]) {
    if (t.kind !== 'tool' || !serverRef(t.server)) continue;
    const key = 'server:' + t.server;
    if (!details.has(key)) details.set(key, { kind: 'server', name: t.server, id: t.server, tools: [] });
    details.get(key).tools.push(t.name);
  }
  return details;
}
// The MCP server instructions section, one leaf and one detail per server. Instructions may have "## " headings of
// their own, so only a heading that names a known server starts a new one (any heading, if none is known): a server
// with tools, or one whose instructions Claude Code recorded sending (`servers`, display names).
function splitInstructions(chunk, add, details, servers = new Set()) {
  const name = 'MCP server instructions';
  const known = new Set([...[...details.values()].filter((d) => d.kind === 'tool').map((d) => d.server), ...[...servers].map(serverId)]);
  const parts = [{ lines: [] }];
  for (const line of chunk.split('\n')) {
    const m = line.match(/^## (.+)$/);
    if (m && (!known.size || known.has(serverId(m[1])))) parts.push({ display: m[1].trim(), lines: [] });
    parts.at(-1).lines.push(line);
  }
  for (const p of parts) {
    const text = p.lines.join('\n'), tokens = estTok(text);
    if (!p.display) { if (text.trim()) add(name, null, { name: 'section heading', value: tokens }); continue; }
    const id = serverId(p.display);
    add(name, null, { name: id, ref: 'server:' + id, value: tokens });
    details.set('server:' + id, { kind: 'server', name: p.display, id, instructions: p.lines.slice(1).join('\n').trim(), tokens });
  }
}
// Lines of the deferred tool list ("name" or "name: description"), one leaf and one detail per tool.
function deferredLines(lines, add, details) {
  const name = 'Deferred tool names';
  for (const line of lines) {
    const [head, ...rest] = line.split(':'), full = head.trim(), description = rest.join(':').trim();
    if (!full) continue;
    const [group, n] = toolGroup(full);
    add(name, null, { group, name: n, full, ref: 'tool:' + full, value: estTok(line) });
    if (!details.has('tool:' + full)) details.set('tool:' + full, { kind: 'tool', name: full, server: group, deferred: true, ...(description && { description }) });
  }
}
// The skills listing: "- name: description" or "- name (alias): description", where a plugin skill's name has a
// colon of its own; a description may run on over the next lines, up to a blank line or the next skill.
// One leaf and one detail per skill, and a leaf for any other text.
function skillListing(lines, add, details) {
  const name = 'Skills', entries = [], rest = [];
  let open = false; // the last line belongs to a skill's description
  for (const line of lines) {
    const m = line.match(/^- (\S+?)(?: \(([^)]*)\))?: (.*)$/);
    if (m) entries.push({ name: m[1], alias: m[2], description: m[3], lines: [line] });
    else if (open && line.trim()) entries.at(-1).lines.push(line);
    else rest.push(line);
    open = !!m || (open && !!line.trim());
  }
  for (const e of entries) {
    const tokens = estTok(e.lines.join('\n'));
    // A skill of a subdirectory ends its line with "(from <skills folder> — applies when …)": where its folder is.
    let listing = [e.description, ...e.lines.slice(1)].join('\n').trim(), from;
    const scope = listing.match(/\s*\(from (\S[^()]*?) — [^()]*\)$/);
    if (scope) { listing = listing.slice(0, scope.index); from = scope[1]; }
    add(name, null, { name: e.name, ref: 'skill:' + e.name, value: tokens });
    details.set('skill:' + e.name, { kind: 'skill', name: e.name, ...(e.alias && { alias: e.alias }), listing, ...(from && { from }), tokens });
  }
  if (rest.join('').trim()) add(name, null, { name: 'section text', value: estTok(rest.join('\n')) });
}
function splitSections(text, add, details, instructionServers) {
  let name = 'Environment & session', buf = [];
  const instructions = []; // split once every section is read, so all tool names are known
  const flush = () => {
    const chunk = buf.join('\n');
    if (!chunk.trim()) { buf = []; return; }
    add(name, chunk, name === 'Tool schemas at start' && { group: 'system message', name: 'tools it announces', value: estTok(chunk) });
    if (name === 'Deferred tool names') deferredLines(buf.slice(1), add, details);
    if (name === 'MCP server instructions') instructions.push(chunk);
    if (name === 'Skills') skillListing(buf, add, details);
    buf = [];
  };
  for (const line of text.split('\n')) {
    const hit = sectionOf(line);
    if (hit) { flush(); name = hit; }
    buf.push(line);
  }
  flush();
  for (const chunk of instructions) splitInstructions(chunk, add, details, instructionServers);
}

// ---------- listings sent after the first reply ----------
// Claude Code may send the listings later than the first request (when a session opens on a background task's
// notification, the first request has none). They arrive as attachments, which say by their type what they hold, so
// no heading is needed. The exact split counts each under Messages and tallies its share by category; fitStart then
// moves that share into the category. One entry per type: its category, the text it sends, and how that text splits
// into leaves (per skill, server or tool).
const LATE_ATTACHMENTS = {
  skill_listing: { name: 'Skills', text: (a) => a.content ?? '',
    leaves: (text, _a, add, details) => skillListing(text.split('\n'), add, details) },
  mcp_instructions_delta: { name: 'MCP server instructions', text: (a) => (a.addedBlocks ?? []).join('\n\n'),
    leaves: (text, a, add, details) => splitInstructions(text, add, details, new Set(a.addedNames ?? [])) },
  agent_listing_delta: { name: 'Agent listing', text: (a) => (a.addedLines ?? []).join('\n') },
  deferred_tools_delta: { name: 'Deferred tool names', text: (a) => (a.addedLines ?? []).join('\n'),
    leaves: (text, _a, add, details) => deferredLines(text.split('\n'), add, details) },
  environment: { name: 'Environment & session', text: (a) => a.snapshot ?? '' },
  model: { name: 'Environment & session', text: (a) => a.text ?? '' },
  auto_mode: { name: 'Environment & session', text: (a) => JSON.stringify(a) },
};
// The items of such an attachment: { bucket, late: category, w }, and for each tool that became available
// { surfaced: tool name, w }, which joins "Tools loaded this session". Null for any other attachment.
function lateItems(a) {
  const kind = LATE_ATTACHMENTS[a.type];
  if (!kind) return null;
  return [{ bucket: REMINDERS, late: kind.name, w: estTok(kind.text(a)) },
    ...surfacedDefinitions(a).map((t) => ({ surfaced: t.name, w: estTok(JSON.stringify(t)) }))];
}
// The leaves of the given late attachments by category, adding the details of the skills, servers and tools they list.
function lateLeaves(attachments, details) {
  const leaves = new Map();
  const add = (name, _text, child) => { if (child) fileItem(leaves, name, child); };
  for (const a of attachments) { const kind = LATE_ATTACHMENTS[a.type]; kind.leaves?.(kind.text(a), a, add, details); }
  return leaves;
}

// Fit the first request's parts to the exact baseline: scale them to it when the request is complete; with messages
// missing only scale down, and leave what they don't explain as "Other at start". Listings sent after the first reply
// (the exact split filed them under System reminders & attachments, flagged `late`) then move out of Messages into the
// categories of the same name. Items are filed and moved with the tokens they count for.
function fitStart(live, req) {
  const { parts, first, details } = startParts(req);
  const est = sum(parts, (p) => p.est) + sum(first, (x) => x.w);
  if (!est) return;
  const k = req.complete ? live.baseline / est : Math.min(1, live.baseline / est), filed = live.items;
  // The first prompt joins Messages, ahead of what the transcript added after it.
  const prompt = new Map();
  for (const x of first) count(live.buckets, prompt, x, x.w * k);
  for (const [key, xs] of prompt) filed.set(key, [...xs, ...(filed.get(key) ?? [])]);
  live.startInfo = { version: req.version, agentTool: (req.shape.tools ?? []).some((t) => t.name === 'Agent' || t.name === 'Task') };
  live.details = details;
  // Leaves are scaled here, as a category may join leaves of the first request with those of later listings.
  const cats = new Map(parts.map((p) => [p.name, { value: p.est * k, leaves: p.leaves.map((l) => ({ ...l, value: Math.round(l.value * k) })) }]));
  for (const p of parts) for (const x of p.items) { x.v = x.w * k; fileItem(filed, 'start:' + p.name, x); }
  const reminders = filed.get('bucket:' + REMINDERS) ?? [], late = reminders.filter((x) => x.late), values = new Map();
  filed.set('bucket:' + REMINDERS, reminders.filter((x) => !x.late));
  for (const x of late) { values.set(x.late, (values.get(x.late) ?? 0) + x.v); fileItem(filed, 'start:' + x.late, x); }
  const rest = Math.round(live.baseline - est * k);
  const leavesOf = lateLeaves(late.map((x) => x.attachment), details);
  for (const [name, value] of values) {
    if (!value) continue;
    live.buckets[REMINDERS] -= value;
    const c = cats.get(name) ?? cats.set(name, { value: 0, leaves: [] }).get(name);
    // Leaves cover the whole category or none of it.
    const added = scaleTo(leavesOf.get(name) ?? [], value);
    if (added.length && !c.leaves.length && c.value) c.leaves.push({ name: 'in the first request', value: Math.round(c.value) });
    if (!added.length && c.leaves.length) added.push({ name: 'sent after the first reply', value });
    c.leaves.push(...added);
    c.value += value;
    c.late = true;
  }
  live.start = [...cats].map(([name, { leaves, value, late }]) => ({ name, value: Math.round(value), ...(late && { late }),
    ...(filed.get('start:' + name)?.length && { content: 'start:' + name }), children: leaves.length ? byGroup(leaves, serverRef) : undefined }));
  if (rest > 0) live.start.push({ name: 'Other at start', value: rest });
}

function liveSession(entries) {
  const start = contextStart(entries);
  const split = exactSplit(entries, start) ?? estimateSplit(entries, start);
  const req = split.exact ? firstRequest(entries, start) : null;
  if (req) fitStart(split, req);
  split.details = serverDetails(markLoaded(split.loaded, addDefinitions(entries, start, split.details ?? new Map())));
  for (const k in split.buckets) split.buckets[k] = Math.round(split.buckets[k]);
  // The model of the latest reply: /model can switch it during the session (subagents and <synthetic> replies aside).
  const isReply = (o) => o.type === 'assistant' && !o.isSidechain && o.message?.model && o.message.model !== '<synthetic>';
  split.model = entries.findLast(isReply)?.message.model ?? null;
  return split;
}

// ---------- what a tile holds (--serve) ----------
// The items behind a tile whose node has a `content` key, as the split filed them: "start:<category>" (each text the
// first request and later listings sent), "bucket:<Messages bucket>" (each message, thinking block or attachment) or
// "calls:<tool>" (each call, with its input and result); [] for a key with nothing behind it. Each is sized by the
// tokens the split counted for it.
const tileItems = (live, key) => live.items?.get(key) ?? [];
// The list the content view shows: one light row per item, without rendering its text.
const contentList = (items) => items.map((x, i) => ({ i, time: x.time, summary: summaryOf(x), tokens: tokensOf(x), ...(x.res?.is_error && { error: true }) }));
const tokensOf = (x) => (x.use ? Math.round(x.input) + (x.res ? Math.round(x.result) : 0) : Math.round(x.v ?? 0));
function summaryOf(x) {
  if (x.use) return callSummary(x.use.input ?? {});
  if (x.attachment) return (x.attachment.type ?? 'attachment') + ' · ' + firstLine(x.attachment.content ?? x.attachment.text ?? '');
  if (x.block) return firstLine(blockView(x.block)[1]);
  return x.text?.name ?? firstLine(startText(x.text)); // a tool schema by its name
}
// One item in full: { time, summary, error?, sections: [{ label, tokens, text, cut? } or { label, tokens, input }] }.
// A text past MAX_CHARS is cut, as a page can't show megabytes in one block anyway.
const MAX_CHARS = 400000;
function contentItem(x) {
  const section = (label, v, text) => ({ label, tokens: Math.round(v ?? 0),
    ...(text.length > MAX_CHARS ? { text: text.slice(0, MAX_CHARS), cut: text.length - MAX_CHARS } : { text }) });
  let sections;
  if (x.use) {
    sections = [{ label: 'Input', tokens: Math.round(x.input), input: x.use.input ?? {} }];
    if (x.res) sections.push(section('Result', x.result, resultText(x.res.content)));
  } else {
    const [label, text] = x.attachment ? attachmentView(x.attachment) : x.block ? blockView(x.block) : ['Text', startText(x.text)];
    sections = [section(label, x.v, text)];
  }
  return { time: x.time, summary: summaryOf(x), sections, ...(x.res?.is_error && { error: true }) };
}
const attachmentView = (a) => [a.type ?? 'attachment', LATE_ATTACHMENTS[a.type]?.text(a) ?? JSON.stringify(a, null, 2)];
function blockView(b) {
  switch (b.type) {
    case 'text': return ['Text', b.text ?? ''];
    case 'image': return ['image', '[image' + (b.source?.media_type ? ', ' + b.source.media_type : '')
      + (b.source?.data ? ', ' + fmt(b.source.data.length * 3 / 4 / 1024) + ' KB' : '') + ']'];
    case 'thinking': return ['thinking', b.thinking ?? ''];
    case 'redacted_thinking': return ['redacted_thinking', '[redacted thinking]'];
    default: return [b.type, JSON.stringify(b, null, 2)];
  }
}
// A start text: the system prompt's blocks joined, a tool schema laid out as JSON.
const startText = (t) => (Array.isArray(t) ? t.map((b) => b.text ?? JSON.stringify(b)).join('\n\n')
  : typeof t === 'string' ? t : JSON.stringify(t, null, 2));
// A tool result's content as text: its text blocks, with a placeholder for anything else.
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text
  : b.type === 'tool_reference' ? '[loaded tool ' + b.tool_name + ']' : '[' + b.type + ']')).join('\n') : JSON.stringify(c ?? ''));
const clipLine = (t, n = 160) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
// The first line of a text worth showing; a JSON object (a tool schema) by its name.
function firstLine(text) {
  if (typeof text !== 'string') text = JSON.stringify(text ?? '');
  if (/^\s*\{/.test(text)) try { const o = JSON.parse(text); if (typeof o.name === 'string') return o.name; } catch {}
  return clipLine(text.split('\n').map((l) => l.trim()).find((l) => l && !/^[{[]$/.test(l)) ?? '');
}
// One line that tells a call from the others of its tool: its file (with the lines read), command, pattern or query,
// else its first short string argument.
function callSummary(input) {
  const file = input.file_path ?? input.notebook_path;
  if (typeof file === 'string') {
    const from = input.offset ?? 1, lines = input.limit ? ' ' + from + '–' + (from + input.limit - 1) : input.offset ? ' from ' + from : '';
    return clipLine(basename(file) + lines + ' · ' + dirname(file));
  }
  for (const k of ['command', 'pattern', 'query', 'url', 'skill', 'description', 'prompt', 'action'])
    if (typeof input[k] === 'string') return clipLine(firstLine(input[k]) + (k === 'pattern' && input.path ? ' · ' + input.path : ''));
  const str = Object.values(input).find((v) => typeof v === 'string');
  return clipLine(str != null ? firstLine(str) : JSON.stringify(input));
}

// ---------- --serve and --stop: the launcher ----------
// `--serve` starts this script again as a detached server (marked by SERVER_ENV) and waits only until it is listening:
// the server does all the work once, sends back its URL and summary, and keeps running after this process returns.
// One server per session; its pid, URL and key (this script's version and the arguments) are kept in a state file, so
// running --serve again reuses it. A run with another key, or one that finds the page stale, replaces it and passes
// its port on (PORT_ENV) so that an open page's event stream reconnects. A server also replaces itself when its script
// changes (handOver); the version in the key still catches one that missed that, such as a server from before it.
// While it hands over, its state says so (handingOver), and a run waits for the new server rather than start another.
// The server keeps its `claude -p /context` output next to the state file (contextPath), so the servers that replace
// it in the session skip that 10–60s run; an explicit --fresh, --stop and the idle timeout forget it.
// RECHECK_ENV: the wait in ms before each background `claude -p /context` (recheckContext), for the tests.
// FOLLOW_ENV: the transcript the server that handed over was showing (after /clear, not this session's).
const SERVER_ENV = 'CONTEXT_TREEMAP_SERVER', PORT_ENV = 'CONTEXT_TREEMAP_PORT', RECHECK_ENV = 'CONTEXT_TREEMAP_RECHECK_MS';
const FOLLOW_ENV = 'CONTEXT_TREEMAP_FOLLOW';
const isServer = process.env[SERVER_ENV] === '1';
const statePathOf = (id) => join(tmpdir(), 'context-treemap-' + id + '.json');
const stateOf = (transcript) => statePathOf(basename(transcript, '.jsonl'));
let statePath = statePathOf(process.env.CLAUDE_CODE_SESSION_ID ?? 'no-session'); // the server moves it after /clear
const contextPath = () => statePath.replace(/\.json$/, '.context.json');
const scriptPath = fileURLToPath(import.meta.url), scriptDir = dirname(scriptPath);
const buildStamp = sourceStamp(scriptDir), build = sourceHash(scriptDir); // this script's version (all its files); the
// stamp first, so a change in between shows as a change of stamp
let pageFiles; // page/'s files, which page() reads on first use: part of the version, so a change starts a new server
const serverKey = () => JSON.stringify([build, ...args.filter((a) => !['--serve', '--no-open'].includes(a))]);
const fail = (msg) => { console.error(msg); process.exit(1); };
// The editor that skill links open in, as its URL scheme: --editor, else the first of $VISUAL and $EDITOR it knows.
// --editor takes the names on the left (the documented ones); $VISUAL and $EDITOR also the commands on the right.
const EDITOR_SCHEMES = { vscode: 'vscode', 'vscode-insiders': 'vscode-insiders', vscodium: 'vscodium', cursor: 'cursor', windsurf: 'windsurf', zed: 'zed' };
const EDITOR_COMMANDS = { ...EDITOR_SCHEMES, code: 'vscode', 'code-insiders': 'vscode-insiders', codium: 'vscodium' };
function editorScheme() {
  const chosen = opt('--editor');
  if (flag('--editor') && (!chosen || chosen.startsWith('-'))) fail('--editor needs a value: one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  if (chosen === 'none') return null;
  if (chosen) return EDITOR_SCHEMES[chosen] ?? fail('--editor must be one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  const command = (v) => v && basename(v.trim().split(/\s+/)[0]).replace(/\.(exe|cmd)$/i, '').toLowerCase();
  return [process.env.VISUAL, process.env.EDITOR].map((v) => EDITOR_COMMANDS[command(v)]).find(Boolean) ?? null;
}
// stdout to a pipe is asynchronous on macOS: let it drain before exiting, or the summary gets cut off.
const exitAfterOutput = () => new Promise((r) => process.stdout.write('', r)).then(() => process.exit(0));
if (flag('--stop')) { stopServer(true); rmSync(contextPath(), { force: true }); await exitAfterOutput(); }
const editor = editorScheme(); // checked before --serve starts a server that would fail on it
// Inside a session the page is live by default; a saved dump, -o or --static make a file instead.
// --serve asks for the live page, and fails rather than write a file.
const serveFlag = flag('--serve');
if (serveFlag && flag('--static')) fail('--serve and --static exclude each other.');
const sessionFile = input ? null : sessionTranscript();
if (!isServer && serveFlag) {
  if (input) fail('--serve follows a live session; it cannot watch a saved /context dump.');
  if (!sessionFile) fail("--serve needs this session's transcript (CLAUDE_CODE_SESSION_ID): run it inside Claude Code.");
  if (!await launchServer()) fail('The live treemap server did not start.');
  await exitAfterOutput();
}
// Without --serve, a server that doesn't start leaves the static page.
if (!isServer && !flag('--static') && !flag('-o') && sessionFile && await launchServer()) await exitAfterOutput();

function readState(path = statePath) { // the running server of this session, or null
  try { const s = JSON.parse(readFileSync(path, 'utf8')); process.kill(s.pid, 0); return s; } catch { return null; }
}
// Returns the server it stopped (its state), or null.
function stopServer(say) {
  const s = readState();
  if (s) try { process.kill(s.pid, 'SIGTERM'); } catch {}
  rmSync(statePath, { force: true });
  if (say) console.log(s ? 'Stopped the live treemap at ' + s.url : 'No live treemap is running for this session.');
  return s;
}
// Starts this script as a detached server on `port` (0: any) with its output to `out`; resolves its ready message, or
// null if it did not start. The promise carries the process as `child`.
function startServer(port, out, env = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    detached: true, windowsHide: true, stdio: ['ignore', out, out, 'ipc'], env: { ...process.env, [SERVER_ENV]: '1', [PORT_ENV]: String(port), ...env },
  });
  const ready = new Promise((r) => { child.once('message', r); child.once('exit', () => r(null)); child.once('error', () => r(null)); })
    .then((ready) => { if (ready) { child.removeAllListeners(); child.disconnect(); child.unref(); } return ready; });
  return Object.assign(ready, { child });
}
// Reports the server's URL and summary and returns true, or prints its log and returns false if it did not start.
async function launchServer() {
  let running = readState();
  // A server handing over to a changed script: wait for the new one, which a run of the same script can reuse.
  for (const end = Date.now() + 60e3; running?.handingOver && Date.now() < end; running = readState())
    await new Promise((r) => setTimeout(r, 100));
  if (running?.key === serverKey()) { // 409: a new server would read a newer snapshot (snapshotDrift)
    const text = await fetch(running.url + 'summary').then((r) => (r.ok ? r.text() : null), () => null);
    if (text != null) { report(running.url, text, []); return true; }
  }
  if (running) stopServer(false); // the new server takes over its port once it has let go of it
  if (flag('--fresh')) rmSync(contextPath(), { force: true }); // asked for a new measurement
  const logPath = statePath.replace(/\.json$/, '.log'), log = openSync(logPath, 'w');
  const starting = startServer(running ? new URL(running.url).port : 0, log);
  closeSync(log);
  process.stderr.write('Starting the live treemap server …\n');
  const ready = await starting;
  if (!ready) {
    process.stderr.write(readFileSync(logPath, 'utf8'));
    process.stderr.write('Warning: the live treemap server did not start; its log is ' + logPath + '\n');
    if (!serveFlag) process.stderr.write('Writing a static page instead.\n');
    return false;
  }
  report(ready.url, ready.summary, ready.warnings);
  return true;
}
// What both modes print: the page's location, then the summary.
function report(where, text, warnings) {
  for (const w of warnings) process.stderr.write('Warning: ' + w + '\n');
  console.log(where);
  console.log('\n' + text);
  if (!flag('--no-open')) openInBrowser(where);
}

// ---------- /context: read, parse, normalize ----------
// `claude -p /context` takes 10–60s, so it runs in the background while the transcripts are read; `md` waits for it.
// The transcript the page shows and what has been read of it: its entries, the bytes read so far (offset), and the
// index of the /context output the categories come from (snapshotAt: -1 when there is none, as in a session that /clear
// started after it). The server switches it to the next transcript after /clear; only readTranscript sets it.
const tx = { file: null, entries: null, offset: 0, snapshotAt: -1 };
// Reads `file` from the start. A rewrite of the same transcript keeps its snapshot; another transcript has none.
function readTranscript(file) {
  const { entries, next } = readEntries(file);
  Object.assign(tx, { snapshotAt: file === tx.file ? tx.snapshotAt : -1, file, entries, offset: next });
}
let md, fresh = false;
if (input === '-') md = readFileSync(0, 'utf8');
else if (input) md = readFileSync(input, 'utf8');
else {
  if (sessionFile) readTranscript(sessionFile);
  if (tx.entries && !flag('--fresh')) tx.snapshotAt = tx.entries.findLastIndex(isContextOutput);
  if (tx.snapshotAt >= 0) md = tx.entries[tx.snapshotAt].message.content;
  else if (isServer && existsSync(contextPath())) { md = readFileSync(contextPath(), 'utf8'); fresh = true; } // a server before this one ran it
  else {
    process.stderr.write('Running `claude -p /context` for the fixed categories …\n');
    md = runContext();
    fresh = true;
  }
}
// The output of `claude -p /context`, a promise.
function runContext() {
  const opts = { encoding: 'utf8', maxBuffer: 64 << 20 };
  // On Windows an npm-installed `claude` is a .cmd shim, which only starts through a shell.
  // A single command string avoids Node's DEP0190 warning for args combined with `shell`.
  return (process.platform === 'win32' ? promisify(exec)('claude -p /context', opts) : promisify(execFile)('claude', ['-p', '/context'], opts))
    .then((r) => r.stdout);
}
let live = tx.entries ? liveSession(tx.entries) : null; // --serve replaces it on every transcript change
// The transcript can be large, and the items the split filed point into it: only the server needs them again.
if (!isServer) { tx.entries = null; if (live) live.items = null; }
const history = scanHistory(historyScope, days);
md = await md;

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
// The /context output the categories come from, and what is derived from it. Only loadContext sets them: once at the
// start, and again in the server when a later `claude -p /context` lists servers the first run missed (recheckContext).
let meta, tables, categories, windowSize, skills, memory, agents, mcp, toolSize, loadedTools;
// The model of a /context output, without using it; null when the text has no category table.
function contextModel(text) {
  const { meta, tables } = parseContext(text);
  if (!tables['Estimated usage by category']) return null;
  const categories = tables['Estimated usage by category'].rows.map((r) => ({ name: r.Category, value: num(r.Tokens) }));
  const mcp = mcpModel(tables, categories);
  return {
    meta, tables, categories, mcp,
    windowSize: num(String(meta.Tokens ?? '').split('/')[1] ?? ''), // "Tokens: 17.7k / 400k (4%)"
    skills: grouped(tables['Skills'], 'Source', 'Skill'),
    memory: grouped(tables['Memory Files'], 'Type', 'Path', (p) => p.split('/').slice(-2).join('/')),
    agents: grouped(tables['Custom Agents'], 'Source', 'Agent Type'),
    toolSize: new Map(mcp.servers.flatMap(listedTools).map((t) => [t.full, t.value])),
    loadedTools: new Set(mcp.servers.flatMap((s) => s.loaded.map((t) => t.full))),
  };
}
const loadContext = (ctx) => ({ meta, tables, categories, windowSize, skills, memory, agents, mcp, toolSize, loadedTools } = ctx);
const categoryValue = (name) => categories.find((c) => c.name === name)?.value ?? 0;

// A detail table as groups of leaves; the "and N more" remainder becomes one more leaf, flagged `unlisted`.
function grouped(table, groupKey, nameKey, label = (s) => s) {
  if (!table) return [];
  const groups = byGroup(table.rows.map((r) => ({ group: r[groupKey] || 'other', name: label(r[nameKey]), full: r[nameKey], value: num(r[table.tokens]) })));
  if (table.more) groups.push({ name: 'not listed', children: [{ name: table.more.count + ' more', value: table.more.value, unlisted: true }] });
  return groups;
}

// MCP servers, each as { name, loaded: tools, deferred: { tools, unsized, count, value } }, the same for both /context
// formats (`unsized`: the full names of deferred tools of unknown size, which mcpSplit adds; counted, but not in `value`):
// - interactive /context lists the loaded tools and only counts the deferred ones per server ("Other MCP tools, by
//   server"), so `deferred.tools` is empty and `count`/`value` come from that table;
// - `claude -p /context` lists every tool in one table (`listsAll`) and can't say which are loaded; with deferral on,
//   almost all are deferred (its loaded MCP total is usually tiny), so they are all treated as deferred (`guessed`).
function mcpModel(tables, categories) {
  const toolsTable = tables['MCP Tools'], deferredTable = tables['Other MCP tools, by server'];
  const listsAll = !deferredTable, guessed = listsAll && categories.some((c) => c.name === 'MCP tools (deferred)' && c.value > 0);
  const servers = new Map();
  const server = (name) => servers.get(name) ?? servers.set(name, { name, loaded: [], deferred: { tools: [], unsized: [], count: 0, value: 0 } }).get(name);
  for (const r of toolsTable?.rows ?? []) {
    const s = server(r.Server || 'other'), tool = { name: r.Tool.replace(/^mcp__.+?__/, ''), full: r.Tool, ref: 'tool:' + r.Tool, value: num(r[toolsTable.tokens]) };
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
function listedTools(s) { return [...s.loaded, ...s.deferred.tools]; } // every tool /context names, with its schema size
loadContext(contextModel(md) ?? fail('Could not find the "Estimated usage by category" table in the input.'));

// The MCP servers with loaded tools that `claude -p /context` does not list, as it ran before they connected: the
// servers whose sizes mcpSplit estimates from the definitions.
const missingServers = (live) => (fresh && mcpSplit(live)?.filter((s) => s.loaded.some((t) => t.estimated)).map((s) => s.name)) || [];

// The MCP servers with their tools sorted into loaded and deferred as the session has them now, in the shape of
// `mcp.servers`, or null when /context already says so (interactive) or the transcript can't (no recorded first request).
// A tool is loaded when the first request sent its full schema, or it became available or ToolSearch loaded it since.
// Sizes come from /context; a tool it doesn't list (its server wasn't connected for `claude -p`) is sized from its
// definition if loaded (`estimated`), else counted by name only, in `deferred.unsized`. A tool /context lists that the
// request doesn't name stays deferred.
function mcpSplit(live) {
  if (!mcp.guessed || !live?.details) return null;
  const known = [...live.details.values()].filter((d) => d.kind === 'tool' && d.name.startsWith('mcp__'));
  if (!known.length) return null;
  const isLoaded = (full) => { const d = live.details.get('tool:' + full); return live.loaded.has(full) || !!d && (!d.deferred || !!d.loaded); };
  const servers = new Map();
  const server = (name) => servers.get(name) ?? servers.set(name, { name, loaded: [], deferred: { tools: [], unsized: [], count: 0, value: 0 } }).get(name);
  const place = (s, tool) => {
    if (isLoaded(tool.full)) s.loaded.push(tool);
    else { s.deferred.tools.push(tool); s.deferred.count++; s.deferred.value += tool.value; }
  };
  for (const s of mcp.servers) for (const tool of listedTools(s)) place(server(s.name), tool);
  // A definition's ≈ chars/4 undercounts schemas: correct it by how /context's sizes compare with that estimate for the
  // tools it did size.
  const pairs = known.filter((d) => toolSize.has(d.name) && d.tokens);
  const ratio = sum(pairs, (d) => toolSize.get(d.name)) / sum(pairs, (d) => d.tokens) || 1;
  for (const d of known) {
    if (toolSize.has(d.name)) continue;
    const [group, name] = toolGroup(d.name);
    const tool = { name, full: d.name, ref: 'tool:' + d.name };
    if (isLoaded(d.name)) place(server(group), { ...tool, value: Math.round((d.tokens ?? 0) * ratio), estimated: true });
    else { const def = server(group).deferred; def.unsized.push(d.name); def.count++; }
  }
  return [...servers.values()];
}

// A server's cost if all its tools were loaded, as far as /context sized them.
const fullCost = (s) => (!s.unsized ? fmt(s.full) + ' if all its tools were loaded'
  : s.unsized === s.deferred && !s.loaded ? 'size with all its tools loaded unknown, because /context did not list this server'
  : 'at least ' + fmt(s.full) + ' if all its tools were loaded (/context gave no size for ' + s.unsized + ' of them)');

// What each MCP server costs every session, as opposed to what its full schemas would cost if loaded.
// A deferred tool is in context only as its name (mcp__server__tool) until ToolSearch loads it.
// Server instructions are always in context too, but /context reports them only as one total.
function serverCosts(servers = mcp.servers) {
  const nameTok = (full) => estTok(full) + 1;
  const AVG_TOOL_NAME = 20; // chars after "mcp__server__", for the deferred tools interactive /context only counts
  return servers.map((s) => ({
    name: s.name, loaded: s.loaded.length, deferred: s.deferred.count,
    value: sum(s.loaded) + sum(s.deferred.tools, (t) => nameTok(t.full)) + sum(s.deferred.unsized, nameTok)
      + (s.deferred.count - s.deferred.tools.length - s.deferred.unsized.length) * nameTok('mcp__' + s.name + '__' + 'x'.repeat(AVG_TOOL_NAME)),
    full: sum(s.loaded) + s.deferred.value,
    unsized: s.deferred.unsized.length, // deferred tools of unknown size, not in `full`
  }));
}

// Skills and MCP servers in context now that the scanned transcripts never used.
// Skill names differ by where they appear ("docs" in /context, "anthropic-skills:docs" in a call), so match on the part after the last colon.
function findUnused(history, servers) {
  const listed = skills.flatMap((g) => g.children.filter((c) => !c.unlisted).map((c) => ({ ...c, source: g.name })));
  const isSkill = new Set(listed.map((c) => bareSkill(c.name)));
  const fired = new Map(); // bare skill name -> times invoked (Skill tool + slash command)
  const add = (name, n) => fired.set(bareSkill(name), (fired.get(bareSkill(name)) ?? 0) + n);
  for (const [name, n] of history.skillCalls) add(name, n);
  for (const [name, n] of history.commands) if (isSkill.has(bareSkill(name))) add(name, n);
  return {
    fired: [...fired].map(([name, uses]) => ({ name, uses })),
    skills: listed.filter((c) => !fired.has(bareSkill(c.name))),
    servers: serverCosts(servers).filter((s) => !history.groups.has(s.name)),
    unlistedSkills: tables['Skills']?.more?.count ?? 0,
    unlistedServers: mcp.moreServers?.count ?? 0,
  };
}

// ---------- the page model ----------
const serverRow = (name, tools, value, title = name) => ({ name: serverLabel(name) + ' · ' + tools + ' tools', title, value, ref: serverRef(name), tools });
// A sidebar row's size and hover text, as the page and the summary show them, from its flags: `estimated`, the number
// of tools sized from their definitions because /context did not list them; `unsized`, the number of tools of unknown
// size, not in `value`; `ifLoaded`, a deferred size (what loading every tool would cost). `tools` is a server row's
// tool count. The page gets these functions as they are.
const rowSize = (r) => (r.unsized && r.unsized === r.tools ? 'unknown'
  : (r.estimated ? '≈' : r.unsized ? '≥' : '') + fmt(r.value) + (r.ifLoaded ? ' if loaded' : ''));
const rowTools = (r, n) => (!r.tools ? 'this tool' : n === r.tools ? 'this server' : n + ' of its tools');
const rowTitle = (r) => (r.title || r.name)
  + (r.estimated ? ': estimated, because /context did not list ' + rowTools(r, r.estimated) : '')
  + (!r.unsized ? '' : r.unsized === r.tools ? ': size unknown, because /context did not list this server'
    : ': /context gave no size for ' + rowTools(r, r.unsized));
const NOTES = {
  loaded: 'Tools whose full schema is in context.',
  loadedUnknown: 'Tools whose full schema is in context. This /context output does not list them; enable "deferred tool schemas" for per-tool sizes.',
  deferred: 'Only tool names are in context. Sizes are what each server would cost if all its tools were loaded.',
  messagesExact: "This conversation since its first reply. Totals per reply and per step are the API's own token counts; only the split within a step is estimated.",
  messagesEstimated: 'This conversation now, since the last compaction. Estimated from the transcript (≈ chars/4).',
  toolsLoadedExact: 'Full definitions of tools that ToolSearch loaded (what the context grew by beyond the text that arrived with them) or that became available during the session.',
  toolsLoadedEstimated: 'Full definitions of tools that ToolSearch loaded, sized from /context, or that became available during the session.',
  startSplit: 'How the context you started with is divided up. Claude Code saved the first request it sent, so each part (system prompt, tools, skills, memory files and so on) is measured from what was actually sent. The total is exact; the split between the parts is a close estimate.',
  atStartPartial: 'Part of the context at the first reply that the recorded first request does not explain: some of its messages were not found in the transcript.',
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
  const counted = new Set(loaded.filter((t) => t.at < tx.snapshotAt && loadedTools.has(t.full)).map((t) => t.full));
  const less = (c, value) => ({ ...c, value: Math.max(0, c.value - value) });
  const cats = categories.map((c) => {
    if (c.name === 'MCP tools') return less(c, sum([...counted], (f) => toolSize.get(f)));
    // Loaded tools are in context now, so they leave the deferred ones, each with its share of the category (the tiles
    // are scaled to the category's total, so the others keep their size).
    if (c.name === 'MCP tools (deferred)') {
      const listed = mcp.servers.flatMap((s) => s.deferred.tools), gone = sum(listed.filter((t) => live.loaded.has(t.full)));
      const all = sum(mcp.servers, (s) => s.deferred.value);
      return gone ? less(c, Math.round((c.value * gone) / all)) : c;
    }
    return c;
  });
  const isFixed = (c) => !outOfContext(c.name) && c.name !== 'Messages';
  const fixed = sum(cats.filter(isFixed)), loadedTotal = sum(loaded);
  const parts = messageParts(live), msgs = sumLeaves(parts);
  const k = live.exact && fixed > live.baseline ? live.baseline / fixed : 1; // fixed parts can't exceed the baseline
  const atStart = live.exact ? Math.max(0, live.baseline - fixed) : 0;
  const used = live.exact ? live.total : fixed + loadedTotal + msgs;
  const out = [];
  if (live.start) { // the recorded first request replaces /context's fixed categories and "Other at start"
    for (const c of cats) {
      if (isFixed(c)) { if (!out.includes(live.start[0])) out.push(...live.start); continue; }
      if (c.name === 'Messages') {
        if (!out.includes(live.start[0])) out.push(...live.start);
        out.push({ ...c, value: msgs, parts });
        if (loadedTotal) out.push({ name: 'Tools loaded this session', value: loadedTotal, loaded });
      } else if (c.name === 'Free space') out.push({ ...c, value: Math.max(0, windowSize - live.total - categoryValue('Autocompact buffer')) });
      else out.push(c);
    }
    return { cats: out, used: live.total, counted: new Set(), warnings: startWarnings(live) };
  }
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
// The start split finds sections by their opening lines, which Claude Code may reword in any release; the total stays
// exact, but a renamed section's text lands in Environment & session. Flag the two signs of that.
function startWarnings(live) {
  const names = new Set(live.start.map((p) => p.name)), total = sum(live.start), version = live.startInfo.version;
  const cc = version ? 'Claude Code ' + version : 'this Claude Code version';
  const verified = ' (the split was last verified on Claude Code ' + START_VERIFIED_ON
    + (version && version !== START_VERIFIED_ON ? '; this session is ' + version : '') + ').';
  const expected = [
    ['Skills', categoryValue('Skills') > 0],
    ['MCP server instructions', categoryValue('MCP server instructions') > 0],
    ['Deferred tool names', categories.some((c) => /\(deferred\)/i.test(c.name) && c.value > 0)],
    ['Agent listing', live.startInfo.agentTool],
  ];
  const missing = expected.filter(([name, expect]) => expect && !names.has(name)).map(([name]) => name);
  const warnings = [];
  if (missing.length) warnings.push('The first request has no ' + missing.map((n) => '"' + n + '"').join(', ')
    + ' section, though this session should have one. ' + cc
    + ' may have reworded its heading, so that text is probably counted under Environment & session' + verified);
  const env = live.start.find((p) => p.name === 'Environment & session')?.value ?? 0;
  if (total && env / total > 0.25) warnings.push('Environment & session is ' + Math.round(100 * env / total) + '% of the start, more than usual. '
    + cc + ' may have reworded a section heading, so text from another section may be counted here' + verified);
  return warnings;
}
// A bucket or tool leaf names the content the live page can show for it (see tileItems); the static page ignores it.
function messageParts(live) {
  const tools = live.tools.map((g) => (g.children ? { ...g, children: g.children.map((t) => ({ ...t, content: 'calls:' + t.full })) } : { ...g, content: 'calls:' + g.full }));
  return [...Object.entries(live.buckets).map(([name, value]) => ({ name, value, content: 'bucket:' + name })),
    { name: 'Tool calls', children: tools, note: 'Inputs and results of tool calls in this conversation.' }];
}

// Categories that are not tokens in context: deferred tools (only their names are, under another category), and the
// window's free space and autocompact buffer.
const isDeferredCategory = (name) => /\(deferred\)/i.test(name);
const isEmptyCategory = (name) => name === 'Free space' || name === 'Autocompact buffer';
const outOfContext = (name) => isDeferredCategory(name) || isEmptyCategory(name);

// One treemap node per category; `deferred` and `empty` nodes are hidden until their toggle is on.
function categoryNode(c, live, counted, skillRef) {
  const n = c.name, node = { name: n, value: c.value, ...(c.content && { content: c.content }) };
  const startNote = live?.start && [START_NOTES[n], c.late && LATE_NOTE].filter(Boolean).join(' ');
  if (startNote) node.note = startNote;
  const withChildren = (children, extra) => (children.length ? { ...node, ...extra, children: scaleTo(children, c.value) } : { ...node, ...extra });
  if (isDeferredCategory(n)) node.deferred = true;
  if (isEmptyCategory(n)) node.empty = true;
  switch (n) {
    case 'MCP tools': {
      const servers = mcp.servers.map((s) => ({ name: s.name, ref: serverRef(s.name), children: s.loaded.filter((t) => !counted.has(t.full)) }))
        .filter((s) => s.children.length);
      if (mcp.moreTools && !mcp.listsAll) servers.push({ name: 'not listed', children: [{ name: mcp.moreTools.count + ' more', value: mcp.moreTools.value }] });
      return withChildren(servers, { name: 'MCP tools (loaded)', note: mcp.listsAll ? NOTES.loadedUnknown : NOTES.loaded });
    }
    case 'MCP tools (deferred)': {
      // Per tool where /context lists the deferred tools, else one tile per server.
      const servers = mcp.servers.filter((s) => s.deferred.count).flatMap((s) => {
        const group = { name: s.name, ref: serverRef(s.name) };
        if (!s.deferred.tools.length) return [{ ...group, name: s.name + ' · ' + s.deferred.count + ' tools', value: s.deferred.value }];
        const children = s.deferred.tools.filter((t) => !live?.loaded.has(t.full));
        return children.length ? [{ ...group, children }] : [];
      });
      return withChildren(servers, { note: NOTES.deferred });
    }
    case 'Messages': { // a Skill call names the skill as the model wrote it: point it at the listed skill it means
      const callRef = (l) => (l.ref?.startsWith('skill:') ? { ...l, ref: skillRef(l.ref.slice(6)) } : l);
      const parts = c.parts?.map((p) => (p.children ? { ...p, children: p.children.map((g) => (g.children ? { ...g, children: g.children.map(callRef) } : callRef(g))) } : p));
      return parts ? { ...node, children: parts, note: live.exact ? NOTES.messagesExact : NOTES.messagesEstimated } : node;
    }
    case 'Tools loaded this session':
      return { ...node, children: byGroup(c.loaded.map((t) => { const [group, name] = toolGroup(t.full); return { group, name, full: t.full, ref: 'tool:' + t.full, value: t.value }; }), serverRef),
        note: live.exact ? NOTES.toolsLoadedExact : NOTES.toolsLoadedEstimated };
    case 'Other at start': return { ...node, note: live?.start ? NOTES.atStartPartial : NOTES.atStart };
    case 'Skills': // per skill from the first request's listing, else (no listing line recognized) from /context
      return withChildren(c.children?.some((l) => l.ref?.startsWith('skill:')) ? c.children : skills.map((g) => ({ ...g, children: g.children.map((l) => (l.unlisted ? l : { ...l, ref: skillRef(l.full) })) })));
    case 'Memory files': return withChildren(memory);
    case 'Custom agents': return withChildren(agents);
    default: return withChildren(c.children ?? []);
  }
}

// Sidebar sections: { title, hue, note, off, rows: [{ name, title, value, ref, ...flags }] }. `off` marks rows that are
// not tokens in context; rowSize and rowTitle read the flags.
function sidebarSections(cats, live, history, skillRef) {
  const sections = [];
  const add = (title, hue, rows, note, extra) => { if (rows.length) sections.push({ title, hue, note, rows, ...extra }); };
  // The summary prints the categories from the nodes, with their notes (copyOfNodes).
  const catRows = (pick) => cats.filter((c) => c.value > 0 && pick(c.name)).sort(byValue)
    .map((c) => (isDeferredCategory(c.name) ? { name: c.name, title: NOTES.deferred, value: c.value, ifLoaded: true } : { name: c.name, value: c.value }));
  add('Categories', 210, catRows((n) => !outOfContext(n)), undefined, { copyOfNodes: true });
  add('Not in context', 210, catRows(outOfContext), 'Room left in the window, and tools that are available but not loaded. None of this counts toward the total.', { copyOfNodes: true, off: true });
  if (live) {
    const rows = messageParts(live).flatMap((m) => (m.children
      ? m.children.map((g) => ({ name: 'Tool calls › ' + serverLabel(g.name), title: g.name, value: sumLeaves(g.children), ref: g.ref })) : [m])).sort(byValue);
    add('Messages', 330, rows, live.exact
      ? 'This conversation so far. The total is exact; how it divides over these rows is a close estimate.'
      : 'This conversation so far, estimated from the text of the transcript (it has no exact token counts yet).');
  }
  const split = mcpSplit(live), servers = split ?? mcp.servers;
  // A size from a tool's definition rather than /context is `estimated`.
  const serverRows = (pick) => servers.map((s) => ({ s, tools: pick(s) })).filter((x) => x.tools.length)
    .map(({ s, tools }) => {
      const n = tools.filter((t) => t.estimated).length;
      return { ...serverRow(s.name, tools.length, sum(tools)), ...(n && { estimated: n }) };
    }).sort(byValue);
  const toolRows = (pick) => servers.flatMap((s) => pick(s).map((t) => ({ name: t.name + ' (' + s.name.replace(/^claude_ai_/, '') + ')', title: t.full, value: t.value, ref: 'tool:' + t.full, ...(t.estimated && { estimated: 1 }) })))
    .sort(byValue).slice(0, 20);
  if (mcp.listsAll && !split) {
    add('MCP tool schemas by server', 12, serverRows(listedTools), 'What all of each server\'s tools would take up if loaded. Most tools are deferred: only their name is in context until Claude needs one, so removing a server saves much less than this.');
    add('Heaviest MCP tool schemas', 12, toolRows(listedTools));
  } else {
    add('Loaded MCP tools by server', 12, serverRows((s) => s.loaded), 'Tools whose full definition is in context right now.'
      + (split ? ' ≈ marks an estimated size.' : ''));
    add('Heaviest loaded MCP tools', 12, toolRows((s) => s.loaded));
    add('Deferred MCP servers', 24, servers.filter((s) => s.deferred.count)
      .map((s) => ({ ...serverRow(s.name, s.deferred.count, s.deferred.value), ...(s.deferred.unsized.length && { unsized: s.deferred.unsized.length }) })).sort(byValue),
    'Servers whose tools are loaded only when Claude needs them. Sizes are what all their tools would take up if loaded; right now only the names are in context, so removing one saves little.');
    if (split) add('Heaviest deferred MCP tools', 24, toolRows((s) => s.deferred.tools), 'Size if loaded. Right now only the name is in context.');
  }
  add('Heaviest skills', 55, skills.flatMap((g) => g.children.filter((c) => !c.unlisted)).map((c) => ({ ...c, ref: skillRef(c.full) })).sort(byValue).slice(0, 12));
  if (history) sections.push(...usageSections(history, findUnused(history, servers), skillRef, !split && mcp.guessed));
  return sections;
}
function usageSections(history, u, skillRef, guessed) {
  const scope = 'in ' + history.sessions + ' sessions ' + (history.scope === 'all' ? 'across all projects' : 'of this project')
    + (history.days ? ' from the last ' + history.days + ' days' : '');
  const hint = history.scope === 'all' ? '' : ' Ones used only in other projects show up here too; run with --history all to count those.';
  const sections = [
    { title: 'Skills used', hue: 55, note: 'How often each skill was used, by Claude or as a slash command.',
      rows: u.fired.map((s) => ({ name: s.name, value: s.uses, ref: skillRef(s.name) })).sort(byValue) },
    { title: 'Unused skills', hue: 55,
      note: 'Installed skills not used ' + scope + '. The size is what each one adds to every session just by being listed.' + hint
        + (u.unlistedSkills ? ' ' + u.unlistedSkills + ' more skills could not be checked because /context did not list them; run with --fresh for the full list.' : ''),
      rows: u.skills.map((s) => ({ name: s.name + ' · ' + s.source, title: s.name, value: s.value, ref: skillRef(s.full ?? s.name) })).sort(byValue) },
    { title: 'Unused MCP servers', hue: 12,
      note: 'Connected servers whose tools were not called ' + scope + '. The size is roughly what each one costs every session: the full definitions of its loaded tools plus the names of the rest'
        + (guessed ? ' (this /context output does not say which tools are loaded, so all count as deferred)' : '')
        + ', not counting its instructions, which /context does not size per server. Hover over a row to see the size with all its tools loaded.' + hint
        + (u.unlistedServers ? ' ' + u.unlistedServers + ' more servers could not be checked because /context did not list them.' : ''),
      rows: u.servers.map((s) => serverRow(s.name, s.loaded + s.deferred, s.value,
        s.name + ': ≈' + fmt(s.value) + ' every session (' + s.loaded + ' tools loaded, ' + s.deferred + ' deferred); ' + fullCost(s))).sort(byValue) },
  ].filter((s) => s.rows.length);
  if (!u.skills.length && !u.servers.length && !u.unlistedSkills && !u.unlistedServers) sections.push({ note: 'Every installed skill and connected MCP server was used ' + scope + '.', rows: [] });
  return sections;
}

// The ways the page has drifted from the /context snapshot read at startup: [{ code, text, restart }]. The texts go in
// the header; `restart` marks the ones a new server would fix, because it would read something newer, and makes the
// live server's /summary answer 409 so the next run starts one.
function snapshotDrift(live) {
  if (!live) return [];
  const out = [];
  // /context names the model as the transcript does, perhaps with a suffix such as "[1m]"; the window is its own.
  const contextModel = String(meta.Model ?? '').replace(/\[.*\]$/, '').trim();
  if (live.model && contextModel && live.model !== contextModel)
    out.push({ code: 'model', restart: false, text: 'model changed since /context (was ' + meta.Model + '): the window size may differ; run /context, then the treemap again' });
  // After /clear the server shows the new session; with no recorded first request, its start still comes from /context.
  if (tx.file && sessionFile && tx.file !== sessionFile && !live.start)
    out.push({ code: 'clear', restart: false, text: 'following the session /clear started; start categories from the earlier /context' });
  if (tx.entries && !flag('--fresh') && tx.entries.findLastIndex(isContextOutput) > tx.snapshotAt)
    out.push({ code: 'context', restart: true, text: 'newer /context output: run with --serve again to use it' });
  return out;
}

// The page model for the session as `live` describes it (or for the /context snapshot alone, without one).
// Everything from /context and the history scan is fixed; only `live` changes as the session goes on.
function buildData(live) {
  const { cats, used, counted, warnings = [] } = live ? liveCategories(live) : { cats: categories, counted: new Set() };
  const details = new Map(live?.details), skillRef = addSkillDetails(details, skills);
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const drift = snapshotDrift(live);
  const startSplit = live?.start && 'start split from the first request' + (live.startInfo.version ? ' (Claude Code ' + live.startInfo.version + ')' : '');
  const data = {
    header: live
      ? [live.model ?? meta.Model,
        live.time && (live.exact ? 'exact, last reply at ' : 'estimated, transcript at ') + hhmm(live.time),
        ...(startSplit ? [startSplit] : []),
        ...drift.map((d) => d.text)]
      : [meta.Model, fresh ? 'fresh session' : 'saved /context output'],
    // Hover text for header items, by their text; not in the summary.
    headerNotes: startSplit ? { [startSplit]: NOTES.startSplit } : {},
    // The used total and the window, shown over the sidebar's context bar rather than in the header.
    usage: live ? (live.exact ? '' : '≈') + fmt(used) + ' / ' + fmt(windowSize) + ' (' + Math.round(100 * used / windowSize) + '%)' : meta.Tokens,
    nodes: cats.map((c) => categoryNode(c, live, counted, skillRef)),
    sidebar: [...warnings.map((note) => ({ title: 'Check the start split', hue: 0, note, rows: [] })), ...sidebarSections(cats, live, history, skillRef)],
    // What a click on a tile or row shows, by the id its `ref` (or a tool's `full` name) points at; not in the summary.
    details: Object.fromEntries(details),
    editor, // URL scheme for opening skill folders, or null
  };
  return { data, warnings, restart: drift.some((d) => d.restart) };
}

if (isServer) await serve();
else {
  const { data, warnings } = buildData(live);
  writeFileSync(outPath, page(data, false));
  report(outPath, summary(data), warnings);
}

// ---------- the live server (--serve) ----------
// Serves the page at /, pushes the page model at /events (SSE) whenever the transcript changes, and the summary at
// /summary. Claude Code appends to the transcript as replies, tool results and attachments arrive; each poll reads only
// the new complete lines and rebuilds the model from the whole session. It stops when no page has been open for a while.
async function serve() {
  const IDLE_MS = 10 * 60e3, POLL_MS = 1000, HEARTBEAT_MS = 20e3;
  // Started by a handover after /clear: show the transcript the old server showed, under that session's state.
  const follow = process.env[FOLLOW_ENV];
  if (follow && follow !== tx.file && existsSync(follow)) { readTranscript(follow); statePath = stateOf(follow); live = liveSession(tx.entries); }
  const clients = new Set();
  // The details barely change during a session but are the bulk of the model: they go out as their own event, only
  // when they change.
  const encode = ({ details, ...rest }) => [JSON.stringify(rest), JSON.stringify(details)];
  // stale: the page drifted from its snapshot in a way a new server would fix (see snapshotDrift), so /summary answers
  // 409 and the next run starts one.
  let { data, warnings, restart: stale } = buildData(live), [json, detailsJson] = encode(data), port = 0, idle;
  const send = (res) => res.write('data: ' + json + '\n\n');
  const sendDetails = (res) => res.write('event: details\ndata: ' + detailsJson + '\n\n');
  const server = createServer((req, res) => {
    // Only pages from this server: a DNS-rebinding page on another host name can't read the session.
    if (req.headers.host !== '127.0.0.1:' + port && req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(data, true));
    else if (path === '/summary') res.writeHead(stale ? 409 : 200, { 'content-type': 'text/markdown; charset=utf-8' }).end(summary(data));
    else if (path === '/content') { // ?key=…: the list of a tile's items; &item=N: one of them in full
      const q = url.searchParams, items = tileItems(live, q.get('key') ?? '');
      const item = q.has('item') ? items[Number(q.get('item'))] : null;
      const body = q.has('item') ? item && contentItem(item) : items.length && contentList(items);
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body || null));
    }
    else if (path === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('event: build\ndata: ' + JSON.stringify(build) + '\n\n'); // a page from another version reloads
      sendDetails(res); send(res); // the page may be older than the model
      clients.add(res); keepAlive();
      req.on('close', () => { clients.delete(res); keepAlive(); });
    } else res.writeHead(404).end();
  });
  // When this script changes (an edit, a pull: any of its files), hand over to a new server running it. The files'
  // sizes and mtimes are checked every poll; a change is acted on once they have stayed the same for a poll, so a save
  // in parts restarts once. A version that doesn't start is not tried again until the script changes once more.
  let stampSeen = buildStamp, changed = false;
  function checkScript() {
    const stamp = sourceStamp(scriptDir);
    if (stamp !== stampSeen) { stampSeen = stamp; changed = true; return; }
    if (!changed || handingOver) return;
    changed = false;
    if (stamp && sourceHash(scriptDir) !== build) handOver();
  }
  // Start this script again as a new server on this port, so the open pages reconnect to it. This one exits once the
  // new one is listening; if that fails, it takes the port back.
  let handingOver = false, successor = null; // successor: the new server's process while it starts
  async function handOver() {
    handingOver = true;
    claimState({ handingOver: true });
    server.close();
    for (const c of clients) c.end();
    const starting = startServer(port, 'inherit', { [FOLLOW_ENV]: tx.file }); // its output goes to this one's log
    successor = starting.child;
    const ready = await starting;
    successor = null;
    if (ready) return shutdown();
    console.error('The changed script did not start a server; this one keeps running.');
    handingOver = false;
    await listen(port).catch(shutdown);
    claimState();
  }
  // No page for IDLE_MS: stop, and forget the `claude -p /context` output, which may be out of date by the next run.
  function keepAlive() {
    clearTimeout(idle);
    if (!clients.size) idle = setTimeout(() => { rmSync(contextPath(), { force: true }); shutdown(); }, IDLE_MS);
  }
  // The transcript to show: after /clear, the newest one the chain leads to. When that session already started a
  // server of its own, this one stops following and keeps its pages until they close.
  const currentTranscript = transcriptChain(Date.now());
  let following = true;
  function nextTranscript() {
    if (!following) return tx.file;
    const file = currentTranscript(tx.file);
    if (file !== tx.file && readState(stateOf(file))) { following = false; return tx.file; }
    return file;
  }
  // Each poll reads the new complete lines; another transcript, or one that was rewritten, is read from the start.
  function update() {
    const file = nextTranscript(), switched = file !== tx.file;
    try {
      const r = !switched && readEntries(file, tx.offset);
      if (!r || r.size < tx.offset) readTranscript(file);
      else if (r.entries.length) { tx.entries.push(...r.entries); tx.offset = r.next; }
      else return;
    } catch { return; } // it may be mid-rename; the next poll retries
    if (switched) { releaseState(); statePath = stateOf(file); claimState(); } // --serve in the new session finds this server
    live = liveSession(tx.entries);
    publish();
  }
  // Rebuilds the page model and pushes what changed.
  function publish() {
    ({ data, restart: stale } = buildData(live));
    const [next, nextDetails] = encode(data);
    if (nextDetails !== detailsJson) { detailsJson = nextDetails; clients.forEach(sendDetails); }
    if (next !== json) { json = next; clients.forEach(send); }
  }
  // `claude -p /context` can run before a slow MCP server connects, leaving its sizes estimated (≈). While a server is
  // missing, run it again in the background a few times, and take a run that lists every server the current one does
  // and more of the missing ones. Some servers never connect for `claude -p`, so it stops after RECHECKS tries, and
  // remembers the servers still missing next to the state file (which stopping a server removes): a new server of the
  // session that misses the same ones skips the rechecks. That expires after RECHECK_TTL, as a server may connect later.
  async function recheckContext() {
    const RECHECKS = 2, RECHECK_TTL = 60 * 60 * 1000 /* 1 hour */, waitMs = Number(process.env[RECHECK_ENV]) || 20e3;
    const path = statePath.replace(/\.json$/, '.rechecked.json'), missing = () => JSON.stringify(missingServers(live).sort());
    try {
      const done = JSON.parse(readFileSync(path, 'utf8'));
      if (done.missing === missing() && Date.now() - done.time < RECHECK_TTL) return;
    } catch {} // none yet
    for (let i = 0; i < RECHECKS && missingServers(live).length; i++) {
      await new Promise((r) => setTimeout(r, waitMs).unref());
      if (handingOver) return; // the new server rechecks
      const text = await runContext().catch(() => null), ctx = text && contextModel(text);
      if (handingOver) return;
      if (!ctx) continue;
      const names = new Set(ctx.mcp.servers.map((s) => s.name));
      if (mcp.servers.every((s) => names.has(s.name)) && missingServers(live).some((n) => names.has(n))) { md = text; saveContext(); loadContext(ctx); publish(); }
    }
    if (missingServers(live).length) writeFileSync(path, JSON.stringify({ missing: missing(), time: Date.now() }));
  }
  // The state file that makes --serve in the session find this server; another server may have replaced it.
  const claimState = (extra) => { writeFileSync(statePath, JSON.stringify({ pid: process.pid, url, key: serverKey(), ...extra })); saveContext(); };
  // The `claude -p /context` output, for the servers that replace this one (under the session it follows now). Written
  // whole, through a rename, as the next server may read it meanwhile.
  function saveContext() { if (fresh) { writeFileSync(contextPath() + '.tmp', md); renameSync(contextPath() + '.tmp', contextPath()); } }
  const releaseState = () => { if (readState()?.pid === process.pid) rmSync(statePath, { force: true }); };
  function shutdown() {
    successor?.kill(); // stopped while handing over: the run that stopped it starts the next server
    for (const c of clients) c.end();
    server.close();
    releaseState();
    process.exit(0);
  }
  // The port of the server this one replaced, if it is still free, so the open page's event stream reconnects.
  const listen = (p) => new Promise((r, j) => server.once('error', j).listen(p, '127.0.0.1', () => { server.off('error', j); r(); }));
  // The server it replaced may hold it for a moment after its SIGTERM; when it is taken for longer, any free port.
  const wanted = Number(process.env[PORT_ENV]) || 0;
  for (const end = Date.now() + 3000; ;) {
    const e = await listen(wanted).then(() => null, (e) => e);
    if (!e) break;
    if (!wanted) throw e;
    if (e.code !== 'EADDRINUSE' || Date.now() > end) { await listen(0); break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  port = server.address().port;
  const url = 'http://127.0.0.1:' + port + '/';
  setInterval(() => { update(); checkScript(); }, POLL_MS);
  setInterval(() => clients.forEach((c) => c.write(': ping\n\n')), HEARTBEAT_MS).unref();
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);
  keepAlive();
  claimState();
  process.send({ url, summary: summary(data), warnings });
  process.disconnect();
  recheckContext();
}

// ---------- HTML ----------
// `live`: the page came from the server and follows its /events stream. Ahead of client.js the script writes the page
// model and the helpers the page shares with it, as their source.
function page(data, live) {
  pageFiles ??= Object.fromEntries(['index.html', 'style.css', 'client.js'].map((f) => [f, readFileSync(join(scriptDir, 'page', f), 'utf8')]));
  const prelude = [
    `let DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};`,
    `const LIVE = ${live};`,
    `const BUILD = ${live ? JSON.stringify(build) : 'null'}; // the script version, to reload when the server runs another`,
    `const estTok = ${estTok}; // the script's own ≈ chars/4 estimate`,
    `const serverLabel = ${serverLabel};`,
    `const rowSize = ${rowSize}, rowTools = ${rowTools}, rowTitle = ${rowTitle};`,
  ].join('\n');
  return pageFiles['index.html']
    .replace('<link rel="stylesheet" href="style.css">', () => '<style>\n' + pageFiles['style.css'] + '</style>')
    .replace('<script src="client.js"></script>', () => '<script>\n' + prelude + '\n' + pageFiles['client.js'] + '</script>');
}

// The page model as short Markdown, printed after the path so Claude can report the numbers without reading the page.
// The categories are the top level of the treemap; the other sidebar sections carry the breakdowns.
function summary({ header, usage, nodes, sidebar }) {
  const nodeLine = (n) => '- ' + n.name + ': ' + rowSize({ value: n.value, ifLoaded: n.deferred }) + (n.note ? ' (' + n.note + ')' : '');
  const [model, ...rest] = header; // the used total goes after the model, as the header had it before the context bar
  const out = ['# Context treemap', [model, usage, ...rest].filter(Boolean).join(' · '), 'Sizes are tokens unless a section says otherwise.',
    '', '## Categories', ...nodes.filter((n) => !n.deferred && !n.empty).map(nodeLine)];
  const off = nodes.filter((n) => n.deferred || n.empty);
  if (off.length) out.push('', '## Not in context', sidebar.find((s) => s.off)?.note ?? 'None of this counts toward the total.', ...off.map(nodeLine));
  for (const s of sidebar.filter((s) => !s.copyOfNodes)) {
    out.push('', ...(s.title ? ['## ' + s.title] : []), ...(s.note ? [s.note] : []),
      ...s.rows.map((r) => { const title = rowTitle(r); return '- ' + r.name + ': ' + rowSize(r) + (r.name.includes(title) ? '' : ' (' + title + ')'); }));
  }
  return out.join('\n');
}

// Open a file or URL with the OS default handler; if that fails, the printed path is enough.
function openInBrowser(target) {
  // Without a display, xdg-open fails silently (or grabs a terminal browser), so say why nothing opened.
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    process.stderr.write('No display found; open the address above in a browser.\n');
    return;
  }
  const cmd = { darwin: 'open', win32: 'explorer.exe' }[process.platform] ?? 'xdg-open';
  const child = spawn(cmd, [target], { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write(`Could not start ${cmd}; open the address above in a browser.\n`));
  child.unref();
}
