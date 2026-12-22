// The session's messages, the first request and the listings sent after it: what a transcript says the context holds.
import { INTERNAL_ATTACHMENTS, contentOf, contextStart, loadedBy, skillOf } from './transcript.mjs';
import { estTok } from '../../shared.mjs';
import { byGroup, getOrInsert, scaleTo, serverId, serverRef, sum, toolGroup } from '../../util.mjs';
/** @import { CallStats, Detail, GroupedRow, TreeNode } from '../../types.js' */
/** @import { AddLeaf, Attachment, Call, Entry, EntryItem, EstimatedLive, ExactLive, FirstRequest, Item, LateAttachment, Live, Split, SplitItem, StartInfo, StartPart, StartItem, ToolDef, Usage } from './types.js' */

// ---------- the session's messages ----------
// A tool call by id, created on first sight: { input, result } in tokens, and where it came from: `use` and `res` (its
// tool_use and tool_result blocks) and `time`.
/**
 * @param {Map<string, Call>} calls
 * @param {string} id
 * @returns {Call}
 */
const call = (calls, id) => getOrInsert(calls, id, () => ({ input: 0, result: 0 }));
// Both splits return { exact, buckets, tools, loaded } where `tools` is server -> tool groups of calls and
// `loaded` maps each tool ToolSearch loaded to { at: entry index, value: tokens, or null if unknown }.
const BUCKETS = ['Your messages & commands', "Claude's replies", 'Thinking', 'Images', 'System reminders & attachments'];
const [YOU, REPLIES, THINKING, IMAGES, REMINDERS] = BUCKETS;

// What one transcript entry put into context, as items weighted ≈ chars/4; both splits share these rules.
// An item is { bucket, w } for text, thinking, images and attachments; { id, w } for a tool call's
// input; { result, w, loads } for a tool result (`loads`: the tools a ToolSearch result loaded); or, for an
// attachment that carries a listing, { bucket, late, w } and { surfaced, w } (see lateItems). Every item also says
// where it came from: `at` (the entry index), `time`, and `block` (the content block) or `attachment`.
/**
 * @param {Entry} o
 * @param {number} i
 * @returns {EntryItem[]}
 */
function itemsOf(o, i) {
  if (o.isSidechain) return [];
  const src = { at: i, time: o.timestamp };
  if (o.type === 'attachment') {
    const a = /** @type {Attachment} */ (o.attachment ?? {});
    if (INTERNAL_ATTACHMENTS.has(a.type)) return [];
    return (lateItems(a) ?? [{ bucket: REMINDERS, w: estTok(JSON.stringify(a)) }]).map((x) => ({ ...x, ...src, attachment: a }));
  }
  if (o.type !== 'user' && o.type !== 'assistant') return [];
  const text = o.type === 'user' ? YOU : REPLIES, c = o.message?.content;
  if (typeof c === 'string') return [{ bucket: text, w: estTok(c), ...src, block: { type: 'text', text: c } }];
  return contentOf(o).flatMap((b) => {
    /**
     * @param {SplitItem} x
     * @returns {EntryItem[]}
     */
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
/**
 * @template T
 * @param {Map<string, T[]>} items
 * @param {string} key
 * @param {T} x
 */
const fileItem = (items, key, x) => getOrInsert(items, key, () => /** @type {T[]} */ ([])).push(x);
// Count `v` tokens of a bucket item, and file it with them as its size: the items under a bucket add up to it.
/**
 * @param {Record<string, number>} buckets
 * @param {Map<string, Item[]>} filed
 * @param {SplitItem} x an item with a bucket
 * @param {number} v
 */
const count = (buckets, filed, x, v) => { buckets[/** @type {string} */ (x.bucket)] += v; x.v = v; fileItem(filed, 'bucket:' + x.bucket, x); };

// Exact split from the usage the API reports with every reply:
//   context(first reply) + every reply's output + every step's new input = context(last reply)
// so the first reply's context is the baseline, each reply's output_tokens is what it added (thinking included,
// as earlier thinking stays in context), and context(n) - context(n-1) - output(n-1) is what arrived in between.
// Only the split inside one reply or one step is estimated, in proportion to ≈ chars/4.
/** @typedef {{ time?: string, items: EntryItem[], before: EntryItem[], usage: Usage }} ApiCall */
/**
 * @param {Entry[]} entries
 * @param {number} start
 * @returns {Split<ExactLive> | null}
 */
function exactSplit(entries, start) {
  /** @param {Usage} u */
  const ctx = (u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  // API calls in order, each with the items it produced and the items that arrived before it.
  // One reply can span several entries (one per content block) that share a message id.
  // Assistant entries without usage (none from the API) add nothing.
  /** @type {ApiCall[]} */
  const calls = [];
  /** @type {Map<string, ApiCall>} */
  const byId = new Map();
  /** @type {EntryItem[]} */
  let gap = [];
  for (let i = start; i < entries.length; i++) {
    const o = entries[i];
    if (o.isSidechain) continue;
    if (o.type === 'assistant' && o.message?.usage) {
      const id = o.message.id ?? 'entry' + i;
      if (!byId.has(id)) { const c = { time: o.timestamp, items: [], before: gap, usage: o.message.usage }; byId.set(id, c); calls.push(c); gap = []; }
      const c = /** @type {ApiCall} */ (byId.get(id));
      c.usage = o.message.usage; // the last entry of a reply carries its final usage
      c.items.push(...itemsOf(o, i));
    } else if (o.type !== 'assistant') gap.push(...itemsOf(o, i));
  }
  if (!calls.length) return null;
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  /** @type {Map<string, Call>} */
  const toolCalls = new Map();
  /** @type {Live['loaded']} */
  const loaded = new Map();
  /** @type {Map<string, Item[]>} */
  const filed = new Map();
  /**
   * @param {SplitItem} x
   * @param {number} v
   */
  const give = (x, v) => count(buckets, filed, x, v);
  // Share `total` over items in proportion to their weights; with no weights it goes to `fallback`.
  /**
   * @template {SplitItem} T
   * @param {T[]} items
   * @param {number} total
   * @param {(x: T, v: number) => void} give
   * @param {(v: number) => void} fallback
   */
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
    /** @param {SplitItem} x */
    const isThinking = (x) => x.bucket === THINKING, items = think ? c.items.filter((x) => !isThinking(x)) : c.items;
    if (think) { // over its thinking blocks, equally when they carry no text
      const thinking = c.items.filter(isThinking);
      if (!thinking.length) buckets[THINKING] += think; // none in the transcript: no item to list it under
      else share(thinking, think, give, (v) => thinking.forEach((x) => give(x, v / thinking.length)));
    }
    share(items, out - think, (x, v) => { if (x.id) call(toolCalls, x.id).input += v; else give(x, v); }, (v) => { buckets[REPLIES] += v; });
  });
  const last = /** @type {ApiCall} */ (calls.at(-1));
  return {
    exact: true,
    baseline: ctx(calls[0].usage),
    total: ctx(last.usage) + (last.usage.output_tokens ?? 0),
    time: last.time,
    buckets, tools: groupCalls(toolCalls, filed), loaded, items: filed,
  };
}

// Estimated split from the text alone, for transcripts without usage figures.
/**
 * @param {Entry[]} entries
 * @param {number} start
 * @returns {Split<EstimatedLive>}
 */
function estimateSplit(entries, start) {
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  /** @type {Map<string, Call>} */
  const calls = new Map();
  /** @type {Live['loaded']} */
  const loaded = new Map();
  /** @type {Map<string, Item[]>} */
  const filed = new Map();
  for (let i = start; i < entries.length; i++) {
    for (const x of itemsOf(entries[i], i)) {
      if (x.id) Object.assign(call(calls, x.id), { use: x.block, time: x.time }).input += x.w;
      else if (x.result) {
        Object.assign(call(calls, x.result), { res: x.block }).result += x.w;
        for (const name of /** @type {string[]} */ (x.loads)) loaded.set(name, { at: x.at, value: null }); // sized from /context later
      } else if (x.surfaced) loaded.set(x.surfaced, { at: x.at, value: (loaded.get(x.surfaced)?.value ?? 0) + x.w });
      else count(buckets, filed, x, x.w);
    }
  }
  const last = entries.findLast((o) => o.timestamp);
  return { exact: false, time: last?.timestamp, buckets, tools: groupCalls(calls, filed), loaded, items: filed };
}

// Aggregate calls (see `call`) into server -> tool groups, filing each call under its tool's content key. A Skill call
// is grouped by the skill it names, else a call by its tool's name.
/**
 * @param {Map<string, Call>} calls
 * @param {Map<string, Item[]>} filed
 * @returns {TreeNode[]}
 */
function groupCalls(calls, filed) {
  /** @type {Map<string, CallStats & { group: string, name: string, full: string, ref: string }>} */
  const tools = new Map();
  for (const c of calls.values()) {
    if (!c.use) continue; // its tool_use is from before the last compaction
    const tool = c.use.name, skill = skillOf(c.use), full = skill ? 'Skill › ' + skill : tool;
    const t = getOrInsert(tools, full, () => {
      const [group, name] = toolGroup(tool, skill);
      return { group, name, full, ref: skill ? 'skill:' + skill : 'tool:' + tool, calls: 0, input: 0, result: 0, max: 0 };
    }), input = Math.round(c.input ?? 0), result = Math.round(c.result ?? 0);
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
// Shapes and blobs are written once per transcript file, not once per session: a subagent's file holds its own, even
// when the session or another agent sent the same (checked on 239 subagents of Claude Code 2.1.34x sessions).
/**
 * @param {Entry[]} entries
 * @param {number} start
 * @param {boolean} agent a subagent's transcript, whose requests have an `agent:…` source
 * @returns {FirstRequest | null}
 */
function firstRequest(entries, start, agent) {
  const firstReply = entries.findIndex((o, i) => i >= start && o.type === 'assistant' && !o.isSidechain && o.message?.usage);
  /** @type {(q: string) => boolean} */
  const ownThread = agent ? (q) => q.startsWith('agent:') : (q) => q === 'repl_main_thread';
  const req = entries.slice(start, firstReply < 0 ? undefined : firstReply)
    .find((o) => o.type === 'api-request' && ownThread(o.querySource ?? 'repl_main_thread'));
  if (!req || req.keep) return null; // `keep` > 0: earlier messages carried over, not in `tail`
  const shape = entries.find((o) => o.type === 'api-request-shape' && o.shapeHash === req.shapeHash)?.shape;
  if (!shape) return null;
  const blobs = new Map(entries.filter((o) => o.type === 'api-request-blob').map((o) => [o.hash, o.message]));
  const messages = /** @type {string[]} */ (req.tail ?? []).map((h) => blobs.get(h));
  const before = entries.slice(start, firstReply < 0 ? undefined : firstReply);
  const summaries = new Set(before.filter((o) => o.isCompactSummary).map((o) => textOf(o.message?.content).trim()));
  // The servers whose instructions Claude Code sent, by display name, including servers without tools.
  const instructionServers = new Set(before.flatMap((o) => (o.attachment?.type === 'mcp_instructions_delta' ? o.attachment.addedNames ?? [] : [])));
  return { shape, messages: /** @type {FirstRequest['messages']} */ (messages.filter(Boolean)), complete: messages.every(Boolean), summaries, instructionServers, version: req.version, time: req.timestamp };
}
/**
 * @param {any} c
 * @returns {string}
 */
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text ?? '').join('') : '');

// Sections of the system-role message, by the line that opens each; text before the first one is Environment & session.
// The Claude Code version whose request records and section headings the start split was last checked against.
// After a Claude Code update, run the script in a real session; if the split still holds (no "Check the start split"
// warning and a plausible Environment & session), bump this. It only appears in warnings, never raises one itself.
export const START_VERIFIED_ON = '2.1.341';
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
/** @param {string} line */
const sectionOf = (line) => START_SECTIONS.find((s) => s.openers.some((re) => re.test(line)))?.name;
const MEMORY_REMINDER = /^<system-reminder>\s*Codebase and user instructions/;
/** @type {Record<string, string>} */
export const START_NOTES = {
  'System prompt': 'The system prompt of the first request.',
  'Tool schemas at start': 'Full schemas of the tools sent with every request, built-in and MCP.',
  'Deferred tool names': 'The list of deferred tools ToolSearch can load: only their names are in context.',
  'Agent listing': 'Descriptions of the agent types the Agent tool can start, built-in and custom.',
  'MCP server instructions': 'Instructions the connected MCP servers give the model.',
  'Environment & session': 'Working directory, platform, git status, account and session context, mode instructions and other reminders.',
  'Compaction summary': 'The summary of the earlier conversation that replaced it at the last compaction.',
};
export const LATE_NOTE = 'Part of it was sent after the first reply, and is sized like Messages: an exact share of its step.';

// The first request as start categories ({ name, est, leaves, items }), what belongs to Messages (the first prompt,
// as items), and the details of its tools and MCP servers (id -> detail, see startDetails). `items` are what the
// category sent, { text, w, time }, where `text` is a string, the system prompt's blocks, or a tool's schema.
// add(name, text, child) counts a text (null for none) under a category, and adds a leaf to it.
/** @typedef {{ name: string, est: number, leaves: GroupedRow[], items: StartItem[] }} StartDraft */
/**
 * @param {FirstRequest} req
 * @returns {{ parts: StartDraft[], first: SplitItem[], details: Map<string, Detail> }}
 */
function startParts(req) {
  /** @type {Map<string, StartDraft>} */
  const parts = new Map();
  /** @type {SplitItem[]} */
  const first = [];
  /** @type {Map<string, Detail>} */
  const details = new Map();
  /** @type {AddLeaf} */
  const add = (name, text, child) => {
    const p = getOrInsert(parts, name, () => ({ name, est: 0, leaves: [], items: [] }));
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
/**
 * @param {Attachment | undefined} a
 * @returns {ToolDef[]}
 */
const surfacedDefinitions = (a) => /** @type {ToolDef[]} */ (/** @type {{ definition?: ToolDef }[]} */ (a?.type === 'deferred_tools_delta' ? a.surfacedDefinitions ?? [] : [])
  .map((s) => s.definition).filter((t) => t?.name));
/**
 * @param {Attachment | undefined} a
 * @returns {ToolDef[]}
 */
const loadedDefinitions = (a) => /** @type {ToolDef[]} */ (a?.type === 'deferred_tools_record' ? a.entries ?? [] : []).filter((t) => t?.name);
/**
 * @param {Entry[]} entries
 * @param {number} start
 * @param {Map<string, Detail>} details
 * @returns {Map<string, Detail>}
 */
function addDefinitions(entries, start, details) {
  for (let i = start; i < entries.length; i++) {
    if (entries[i].isSidechain) continue;
    const a = entries[i].attachment;
    /** @type {[string, ToolDef][]} */
    const defs = [...surfacedDefinitions(a).map((t) => /** @type {[string, ToolDef]} */ (['surfaced', t])), ...loadedDefinitions(a).map((t) => /** @type {[string, ToolDef]} */ (['loaded', t]))];
    for (const [how, t] of defs) {
      const known = details.get('tool:' + t.name);
      if (known?.kind === 'tool' && !known.deferred) continue;
      details.set('tool:' + t.name, { kind: 'tool', name: t.name, server: toolGroup(t.name)[0], [how]: true,
        description: t.description, schema: t.input_schema, tokens: estTok(JSON.stringify(t)) });
    }
  }
  return details;
}
// A loaded tool without a recorded definition keeps its deferred line, but is no longer only a name in context.
/**
 * @param {Live['loaded']} loaded
 * @param {Map<string, Detail>} details
 * @returns {Map<string, Detail>}
 */
function markLoaded(loaded, details) {
  for (const name of loaded.keys()) {
    const d = details.get('tool:' + name);
    if (d?.kind === 'tool' && d.deferred) details.set('tool:' + name, { ...d, loaded: true });
  }
  return details;
}
// Add a detail per MCP server that has tools or instructions, listing its tools in the order they were found.
/**
 * @param {Map<string, Detail>} details
 * @returns {Map<string, Detail>}
 */
function serverDetails(details) {
  for (const d of details.values()) if (d.kind === 'server') d.tools = [];
  for (const t of [...details.values()]) {
    if (t.kind !== 'tool' || !serverRef(t.server)) continue;
    const key = 'server:' + t.server;
    let s = details.get(key);
    if (!s) details.set(key, s = { kind: 'server', name: t.server, id: t.server, tools: [] });
    if (s.kind === 'server') s.tools.push(t.name);
  }
  return details;
}
// The MCP server instructions section, one leaf and one detail per server. Instructions may have "## " headings of
// their own, so only a heading that names a known server starts a new one (any heading, if none is known): a server
// with tools, or one whose instructions Claude Code recorded sending (`servers`, display names).
/**
 * @param {string} chunk
 * @param {AddLeaf} add
 * @param {Map<string, Detail>} details
 * @param {Set<string>} [servers]
 */
function splitInstructions(chunk, add, details, servers = new Set()) {
  const name = 'MCP server instructions';
  const known = new Set([...[...details.values()].filter((d) => d.kind === 'tool').map((d) => d.server), ...[...servers].map(serverId)]);
  /** @type {{ display?: string, lines: string[] }[]} */
  const parts = [{ lines: [] }];
  for (const line of chunk.split('\n')) {
    const m = line.match(/^## (.+)$/);
    if (m && (!known.size || known.has(serverId(m[1])))) parts.push({ display: m[1].trim(), lines: [] });
    parts[parts.length - 1].lines.push(line);
  }
  for (const p of parts) {
    const text = p.lines.join('\n'), tokens = estTok(text);
    if (!p.display) { if (text.trim()) add(name, null, { name: 'section heading', value: tokens }); continue; }
    const id = serverId(p.display);
    add(name, null, { name: id, ref: 'server:' + id, value: tokens });
    details.set('server:' + id, { kind: 'server', name: p.display, id, instructions: p.lines.slice(1).join('\n').trim(), tokens, tools: [] });
  }
}
// Lines of the deferred tool list ("name" or "name: description"), one leaf and one detail per tool.
/**
 * @param {string[]} lines
 * @param {AddLeaf} add
 * @param {Map<string, Detail>} details
 */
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
/**
 * @param {string[]} lines
 * @param {AddLeaf} add
 * @param {Map<string, Detail>} details
 */
function skillListing(lines, add, details) {
  const name = 'Skills';
  /** @type {{ name: string, alias?: string, description: string, lines: string[] }[]} */
  const entries = [];
  /** @type {string[]} */
  const rest = [];
  let open = false; // the last line belongs to a skill's description
  for (const line of lines) {
    const m = line.match(/^- (\S+?)(?: \(([^)]*)\))?: (.*)$/);
    if (m) entries.push({ name: m[1], alias: m[2], description: m[3], lines: [line] });
    else if (open && line.trim()) entries[entries.length - 1].lines.push(line);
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
/**
 * @param {string} text
 * @param {AddLeaf} add
 * @param {Map<string, Detail>} details
 * @param {Set<string>} instructionServers
 */
function splitSections(text, add, details, instructionServers) {
  let name = 'Environment & session';
  /** @type {string[]} */
  let buf = [];
  /** @type {string[]} */
  const instructions = []; // split once every section is read, so all tool names are known
  const flush = () => {
    const chunk = buf.join('\n');
    if (!chunk.trim()) { buf = []; return; }
    add(name, chunk, name === 'Tool schemas at start' ? { group: 'system message', name: 'tools it announces', value: estTok(chunk) } : undefined);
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

// The environment snapshot: a text, or (newer Claude Code) an object, shown one field per line.
/**
 * @param {unknown} s
 * @returns {string}
 */
const snapshotText = (s) => (s == null ? '' : typeof s === 'string' ? s : typeof s !== 'object' ? String(s)
  : Object.entries(s).map(([k, v]) => k + ': ' + (Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v ? JSON.stringify(v) : v)).join('\n'));

// ---------- listings sent after the first reply ----------
// Claude Code may send the listings later than the first request (when a session opens on a background task's
// notification, the first request has none). They arrive as attachments, which say by their type what they hold, so
// no heading is needed. The exact split counts each under Messages and tallies its share by category; fitStart then
// moves that share into the category. One entry per type: its category, the text it sends, and how that text splits
// into leaves (per skill, server or tool).
/** @type {Record<string, LateAttachment>} */
export const LATE_ATTACHMENTS = {
  skill_listing: { name: 'Skills', text: (a) => a.content ?? '',
    leaves: (text, _a, add, details) => skillListing(text.split('\n'), add, details) },
  mcp_instructions_delta: { name: 'MCP server instructions', text: (a) => (a.addedBlocks ?? []).join('\n\n'),
    leaves: (text, a, add, details) => splitInstructions(text, add, details, new Set(a.addedNames ?? [])) },
  agent_listing_delta: { name: 'Agent listing', text: (a) => (a.addedLines ?? []).join('\n') },
  deferred_tools_delta: { name: 'Deferred tool names', text: (a) => (a.addedLines ?? []).join('\n'),
    leaves: (text, _a, add, details) => deferredLines(text.split('\n'), add, details) },
  environment: { name: 'Environment & session', text: (a) => snapshotText(a.snapshot) },
  model: { name: 'Environment & session', text: (a) => a.text ?? '' },
  auto_mode: { name: 'Environment & session', text: (a) => JSON.stringify(a) },
};
// The items of such an attachment: { bucket, late: category, w }, and for each tool that became available
// { surfaced: tool name, w }, which joins "Tools loaded this session". Null for any other attachment.
/**
 * @param {Attachment} a
 * @returns {SplitItem[] | null}
 */
function lateItems(a) {
  const kind = LATE_ATTACHMENTS[a.type];
  if (!kind) return null;
  return [{ bucket: REMINDERS, late: kind.name, w: estTok(kind.text(a)) },
    ...surfacedDefinitions(a).map((t) => ({ surfaced: t.name, w: estTok(JSON.stringify(t)) }))];
}
// The leaves of the given late attachments by category, adding the details of the skills, servers and tools they list.
/**
 * @param {Attachment[]} attachments
 * @param {Map<string, Detail>} details
 * @returns {Map<string, GroupedRow[]>}
 */
function lateLeaves(attachments, details) {
  /** @type {Map<string, GroupedRow[]>} */
  const leaves = new Map();
  /** @type {AddLeaf} */
  const add = (name, _text, child) => { if (child) fileItem(leaves, name, child); };
  for (const a of attachments) { const kind = LATE_ATTACHMENTS[a.type]; kind.leaves?.(kind.text(a), a, add, details); }
  return leaves;
}

// Fit the first request's parts to the exact baseline: scale them to it when the request is complete; with messages
// missing only scale down, and leave what they don't explain as "Other at start". Listings sent after the first reply
// (the exact split filed them under System reminders & attachments, flagged `late`) then move out of Messages into the
// categories of the same name. Items are filed and moved with the tokens they count for.
// A listing filed under System reminders & attachments (see lateItems), counted and with the attachment it came from.
/**
 * @param {Item} x
 * @returns {x is SplitItem & { late: string, v: number, attachment: Attachment }}
 */
const isLate = (x) => 'late' in x && !!x.late;
/**
 * @param {Split<ExactLive>} live
 * @param {FirstRequest} req
 * @returns {{ start: StartPart[], startInfo: StartInfo, details: Map<string, Detail> } | null}
 */
function fitStart(live, req) {
  const { parts, first, details } = startParts(req);
  const est = sum(parts, (p) => p.est) + sum(first, (x) => x.w);
  if (!est) return null;
  const k = req.complete ? live.baseline / est : Math.min(1, live.baseline / est), filed = live.items;
  // The first prompt joins Messages, ahead of what the transcript added after it.
  /** @type {Map<string, Item[]>} */
  const prompt = new Map();
  for (const x of first) count(live.buckets, prompt, x, x.w * k);
  for (const [key, xs] of prompt) filed.set(key, [...xs, ...(filed.get(key) ?? [])]);
  // Leaves are scaled here, as a category may join leaves of the first request with those of later listings.
  /** @type {Map<string, { value: number, leaves: GroupedRow[], late?: boolean }>} */
  const cats = new Map(parts.map((p) => [p.name, { value: p.est * k, leaves: p.leaves.map((l) => ({ ...l, value: Math.round(l.value * k) })) }]));
  for (const p of parts) for (const x of p.items) { x.v = x.w * k; fileItem(filed, 'start:' + p.name, x); }
  const reminders = filed.get('bucket:' + REMINDERS) ?? [], late = reminders.filter(isLate);
  /** @type {Map<string, number>} */
  const values = new Map();
  filed.set('bucket:' + REMINDERS, reminders.filter((x) => !isLate(x)));
  for (const x of late) { values.set(x.late, (values.get(x.late) ?? 0) + x.v); fileItem(filed, 'start:' + x.late, x); }
  const rest = Math.round(live.baseline - est * k);
  const leavesOf = lateLeaves(late.map((x) => x.attachment), details);
  for (const [name, value] of values) {
    if (!value) continue;
    live.buckets[REMINDERS] -= value;
    const c = getOrInsert(cats, name, () => ({ value: 0, leaves: [] }));
    // Leaves cover the whole category or none of it.
    const added = scaleTo(leavesOf.get(name) ?? [], value);
    if (added.length && !c.leaves.length && c.value) c.leaves.push({ name: 'in the first request', value: Math.round(c.value) });
    if (!added.length && c.leaves.length) added.push({ name: 'sent after the first reply', value });
    c.leaves.push(...added);
    c.value += value;
    c.late = true;
  }
  /** @type {StartPart[]} */
  const start = [...cats].map(([name, { leaves, value, late }]) => ({ name, value: Math.round(value), ...(late && { late }),
    ...(filed.get('start:' + name)?.length && { content: 'start:' + name }), children: leaves.length ? byGroup(leaves, serverRef) : undefined }));
  if (rest > 0) start.push({ name: 'Other at start', value: rest });
  const startInfo = { version: req.version, agentTool: (req.shape.tools ?? []).some((t) => t.name === 'Agent' || t.name === 'Task') };
  return { start, startInfo, details };
}

// `agent`: the transcript of a subagent (see subagentsOf). Every entry there is a sidechain entry, which in the
// session's own transcript would be another conversation's: here it is the conversation, so the flag is cleared (in
// place: the entries are the agent's own, and are read again as it grows).
/**
 * @param {Entry[]} entries
 * @param {{ agent?: boolean }} [opts]
 * @returns {Live}
 */
export function liveSession(entries, { agent = false } = {}) {
  if (agent) for (const o of entries) o.isSidechain = false;
  const start = contextStart(entries);
  const exact = exactSplit(entries, start), req = exact && firstRequest(entries, start, agent);
  const fit = exact && req ? fitStart(exact, req) : null;
  const split = exact ?? estimateSplit(entries, start);
  const details = serverDetails(markLoaded(split.loaded, addDefinitions(entries, start, fit?.details ?? new Map())));
  for (const k in split.buckets) split.buckets[k] = Math.round(split.buckets[k]);
  // The model and effort of the latest reply: /model and /effort can switch them during the session (subagents and
  // <synthetic> replies aside).
  /** @param {Entry} o */
  const isReply = (o) => o.type === 'assistant' && !o.isSidechain && o.message?.model !== '<synthetic>';
  const model = entries.findLast((o) => isReply(o) && o.message?.model)?.message?.model ?? null;
  const effort = entries.findLast((o) => isReply(o) && typeof o.effort === 'string')?.effort ?? null;
  if (!exact) return { ...split, details, model, effort };
  return fit ? { ...exact, start: fit.start, startInfo: fit.startInfo, details, model, effort } : { ...exact, details, model, effort };
}
