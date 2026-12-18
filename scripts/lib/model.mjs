// The page model: MCP accounting, the treemap nodes, the sidebar sections and the header, built from the /context model
// and the session (`live`); and the same numbers as Markdown for Claude (summary).
import { listedTools } from './context.mjs';
import { LATE_NOTE, START_NOTES, START_VERIFIED_ON } from './messages.mjs';
import { addSkillDetails, bareSkill } from './skills.mjs';
import { isContextOutput } from './transcript.mjs';
import { estTok, fmt, rowSize, rowTitle, serverLabel } from './shared.mjs';
import { byGroup, byValue, getOrInsert, scaleTo, serverRef, sum, sumLeaves, toolGroup } from './util.mjs';
/** @import { Category, CategoryNode, Ctx, Data, History, Inputs, LeafNode, Live, LiveCategory, McpServer, McpTool, NodeBase, Picker, Row, Section, ServerCost, SkillRef, StartedLive, TrackedAgent, TreeNode, Unused } from './types.js' */

// The MCP servers with loaded tools that `claude -p /context` does not list, as it ran before they connected: the
// servers whose sizes mcpSplit estimates from the definitions.
/**
 * @param {Live | null} live
 * @param {Inputs} inputs
 * @returns {string[]}
 */
export const missingServers = (live, inputs) => (inputs.fresh && mcpSplit(live, inputs.ctx)?.filter((s) => s.loaded.some((t) => t.estimated)).map((s) => s.name)) || [];

// The MCP servers with their tools sorted into loaded and deferred as the session has them now, in the shape of
// `mcp.servers`, or null when /context already says so (interactive) or the transcript can't (no recorded first request).
// A tool is loaded when the first request sent its full schema, or it became available or ToolSearch loaded it since.
// Sizes come from /context; a tool it doesn't list (its server wasn't connected for `claude -p`) is sized from its
// definition if loaded (`estimated`), else counted by name only, in `deferred.unsized`. A tool /context lists that the
// request doesn't name stays deferred.
/**
 * @param {Live | null} live
 * @param {Ctx} ctx
 * @returns {McpServer[] | null}
 */
function mcpSplit(live, { mcp, toolSize }) {
  if (!mcp.guessed || !live?.details) return null;
  const known = [...live.details.values()].filter((d) => d.kind === 'tool' && d.name.startsWith('mcp__'));
  if (!known.length) return null;
  /** @param {string} full */
  const isLoaded = (full) => { const d = live.details.get('tool:' + full); return live.loaded.has(full) || d?.kind === 'tool' && (!d.deferred || !!d.loaded); };
  /** @type {Map<string, McpServer>} */
  const servers = new Map();
  /**
   * @param {string} name
   * @returns {McpServer}
   */
  const server = (name) => getOrInsert(servers, name, () => ({ name, loaded: [], deferred: { tools: [], unsized: [], count: 0, value: 0 } }));
  /**
   * @param {McpServer} s
   * @param {McpTool} tool
   */
  const place = (s, tool) => {
    if (isLoaded(tool.full)) s.loaded.push(tool);
    else { s.deferred.tools.push(tool); s.deferred.count++; s.deferred.value += tool.value; }
  };
  for (const s of mcp.servers) for (const tool of listedTools(s)) place(server(s.name), tool);
  // A definition's ≈ chars/4 undercounts schemas: correct it by how /context's sizes compare with that estimate for the
  // tools it did size.
  const pairs = known.filter((d) => toolSize.has(d.name) && d.tokens);
  const ratio = sum(pairs, (d) => /** @type {number} */ (toolSize.get(d.name))) / sum(pairs, (d) => d.tokens) || 1;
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
/**
 * @param {ServerCost} s
 * @returns {string}
 */
const fullCost = (s) => (!s.unsized ? fmt(s.full) + ' if all its tools were loaded'
  : s.unsized === s.deferred && !s.loaded ? 'size with all its tools loaded unknown, because /context did not list this server'
  : 'at least ' + fmt(s.full) + ' if all its tools were loaded (/context gave no size for ' + s.unsized + ' of them)');

// What each MCP server costs every session, as opposed to what its full schemas would cost if loaded.
// A deferred tool is in context only as its name (mcp__server__tool) until ToolSearch loads it.
// Server instructions are always in context too, but /context reports them only as one total.
/**
 * @param {McpServer[]} servers
 * @returns {ServerCost[]}
 */
function serverCosts(servers) {
  /** @param {string} full */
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
/**
 * @param {History} history
 * @param {McpServer[]} servers
 * @param {Ctx} ctx
 * @returns {Unused}
 */
function findUnused(history, servers, { skills, tables, mcp }) {
  const listed = skills.flatMap((g) => g.children.filter((c) => !c.unlisted).map((c) => ({ ...c, source: g.name })));
  const isSkill = new Set(listed.map((c) => bareSkill(c.name)));
  /** @type {Map<string, number>} */
  const fired = new Map(); // bare skill name -> times invoked (Skill tool + slash command)
  /**
   * @param {string} name
   * @param {number} n
   */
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
/**
 * @param {string} name
 * @param {number} tools
 * @param {number} value
 * @param {string} [title]
 * @returns {Row}
 */
const serverRow = (name, tools, value, title = name) => ({ name: serverLabel(name) + ' · ' + tools + ' tools', title, value, ref: serverRef(name), tools });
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
  agentView: 'A subagent\'s own context window, from its transcript. The window size and autocompact buffer come from the session\'s /context, so they may not match the agent\'s model. The session\'s MCP servers, skills and history are left out: they are the session\'s.',
  agentAtStart: 'The context at the first reply: the system prompt, tool schemas, first prompt and listings. The transcript does not record the request that was sent, so this is not split up.',
  earlierView: 'An earlier session of this project, from its transcript: not live. The window size and autocompact buffer come from the current session\'s /context, so they may not match its model. MCP servers, skills and history are left out: they are the current session\'s.',
  atStart: 'Part of the context at the first reply that the /context categories do not explain: the first prompt, system reminders and listings, a summary of earlier conversation after compaction, and differences between this session and the /context snapshot.',
};

// The categories as they stand now. With exact figures, the first reply's context is the baseline and /context's fixed
// categories are fitted inside it, with what they don't explain as "Other at start"; Messages and the tools loaded since
// add up exactly to the last reply's context. Deferred categories are not part of the window total, and the
// autocompact buffer is reserved, not used.
/**
 * @param {Live} live
 * @param {Inputs} inputs
 * @returns {{ cats: LiveCategory[], used: number, counted: Set<string>, warnings?: string[] }}
 */
function liveCategories(live, { ctx, tx, foreign }) {
  const { categories, mcp, toolSize, loadedTools, windowSize } = ctx;
  const loaded = [...live.loaded].map(([full, l]) => ({ full, at: l.at, value: Math.round(l.value ?? toolSize.get(full) ?? 0) })).filter((t) => t.value);
  // "Tools loaded this session" holds everything ToolSearch loaded since the last compaction, whenever /context ran.
  // A /context run in this session already counts the tools loaded before it under MCP tools, so they are taken out
  // there: they were not in context at the first reply, so leaving them in would inflate the fixed categories past the
  // baseline (shrinking "Other at start") and count them twice.
  const counted = new Set(loaded.filter((t) => t.at < tx.snapshotAt && loadedTools.has(t.full)).map((t) => t.full));
  /**
   * @param {Category} c
   * @param {number} value
   * @returns {Category}
   */
  const less = (c, value) => ({ ...c, value: Math.max(0, c.value - value) });
  /** @param {Category} c */
  const isFixed = (c) => !outOfContext(c.name) && c.name !== 'Messages';
  const cats = categories.map((c) => {
    if (c.name === 'MCP tools') return less(c, sum([...counted], (f) => /** @type {number} */ (toolSize.get(f))));
    // Loaded tools are in context now, so they leave the deferred ones, each with its share of the category (the tiles
    // are scaled to the category's total, so the others keep their size).
    if (c.name === 'MCP tools (deferred)') {
      const listed = mcp.servers.flatMap((s) => s.deferred.tools), gone = sum(listed.filter((t) => live.loaded.has(t.full)));
      const all = sum(mcp.servers, (s) => s.deferred.value);
      return gone ? less(c, Math.round((c.value * gone) / all)) : c;
    }
    return c;
  });
  const fixed = sum(cats.filter(isFixed)), loadedTotal = sum(loaded);
  const parts = messageParts(live), msgs = sumLeaves(parts);
  const k = live.exact && fixed > live.baseline ? live.baseline / fixed : 1; // fixed parts can't exceed the baseline
  const atStart = live.exact ? Math.max(0, live.baseline - fixed) : 0;
  const used = live.exact ? live.total : fixed + loadedTotal + msgs;
  /** @type {LiveCategory[]} */
  const out = [];
  if (live?.start) { // the recorded first request replaces /context's fixed categories and "Other at start"
    for (const c of cats) {
      if (isFixed(c)) { if (!out.includes(live.start[0])) out.push(...live.start); continue; }
      if (c.name === 'Messages') {
        if (!out.includes(live.start[0])) out.push(...live.start);
        out.push({ ...c, value: msgs, parts });
        if (loadedTotal) out.push({ name: 'Tools loaded this session', value: loadedTotal, loaded });
      } else if (c.name === 'Free space') out.push({ ...c, value: Math.max(0, windowSize - live.total - categoryValue(ctx, 'Autocompact buffer')) });
      else out.push(c);
    }
    // Another transcript's first request (a subagent's, an earlier session's) need not list what /context does.
    return { cats: out, used: live.total, counted: new Set(), warnings: foreign ? [] : startWarnings(live, ctx) };
  }
  for (const c of cats) {
    if (c.name === 'Messages') {
      if (atStart) out.push({ name: foreign ? 'At start' : 'Other at start', value: atStart });
      out.push({ ...c, value: msgs, parts });
      if (loadedTotal) out.push({ name: 'Tools loaded this session', value: loadedTotal, loaded });
    } else if (c.name === 'Free space') out.push({ ...c, value: Math.max(0, windowSize - used - categoryValue(ctx, 'Autocompact buffer')) });
    else out.push(isFixed(c) && k !== 1 ? { ...c, value: Math.round(c.value * k) } : c);
  }
  return { cats: out, used, counted };
}
// The start split finds sections by their opening lines, which Claude Code may reword in any release; the total stays
// exact, but a renamed section's text lands in Environment & session. Flag the two signs of that.
/**
 * @param {StartedLive} live
 * @param {Ctx} ctx
 * @returns {string[]}
 */
function startWarnings(live, ctx) {
  const names = new Set(live.start.map((p) => p.name)), total = sum(live.start), version = live.startInfo.version;
  const cc = version ? 'Claude Code ' + version : 'this Claude Code version';
  const verified = ' (the split was last verified on Claude Code ' + START_VERIFIED_ON
    + (version && version !== START_VERIFIED_ON ? '; this session is ' + version : '') + ').';
  /** @type {[string, boolean][]} */
  const expected = [
    ['Skills', categoryValue(ctx, 'Skills') > 0],
    ['MCP server instructions', categoryValue(ctx, 'MCP server instructions') > 0],
    ['Deferred tool names', ctx.categories.some((c) => /\(deferred\)/i.test(c.name) && c.value > 0)],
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
/**
 * @param {Live} live
 * @returns {TreeNode[]}
 */
function messageParts(live) {
  const tools = live.tools.map((g) => (g.children ? { ...g, children: g.children.map((t) => ({ ...t, content: 'calls:' + t.full })) } : { ...g, content: 'calls:' + g.full }));
  return [...Object.entries(live.buckets).map(([name, value]) => ({ name, value, content: 'bucket:' + name })),
    { name: 'Tool calls', children: tools, note: 'Inputs and results of tool calls in this conversation.' }];
}

/**
 * @param {Ctx} ctx
 * @param {string} name
 * @returns {number}
 */
const categoryValue = (ctx, name) => ctx.categories.find((c) => c.name === name)?.value ?? 0;
// Categories that are not tokens in context: deferred tools (only their names are, under another category), and the
// window's free space and autocompact buffer.
/**
 * @param {string} name
 * @returns {boolean}
 */
const isDeferredCategory = (name) => /\(deferred\)/i.test(name);
/**
 * @param {string} name
 * @returns {boolean}
 */
const isEmptyCategory = (name) => name === 'Free space' || name === 'Autocompact buffer';
/**
 * @param {string} name
 * @returns {boolean}
 */
const outOfContext = (name) => isDeferredCategory(name) || isEmptyCategory(name);

// One treemap node per category; `deferred` and `empty` nodes are hidden until their toggle is on.
/**
 * @param {LiveCategory} c
 * @param {Live | null} live
 * @param {Set<string>} counted tools already counted under MCP tools (liveCategories)
 * @param {SkillRef} skillRef
 * @param {Ctx} ctx
 * @returns {CategoryNode}
 */
function categoryNode(c, live, counted, skillRef, { mcp, skills, memory, agents }) {
  const n = c.name;
  /** @type {LeafNode} */
  const node = { name: n, value: c.value, ...(c.content && { content: c.content }) };
  const startNote = live?.start && [START_NOTES[n], c.late && LATE_NOTE].filter(Boolean).join(' ');
  if (startNote) node.note = startNote;
  /**
   * @param {TreeNode[]} children
   * @param {Partial<NodeBase>} [extra]
   * @returns {CategoryNode}
   */
  const withChildren = (children, extra) => (children.length ? { ...node, ...extra, children: scaleTo(children, c.value) } : { ...node, ...extra });
  if (isDeferredCategory(n)) node.deferred = true;
  if (isEmptyCategory(n)) node.empty = true;
  switch (n) {
    case 'MCP tools': {
      /** @type {TreeNode[]} */
      const servers = mcp.servers.map((s) => ({ name: s.name, ref: serverRef(s.name), children: s.loaded.filter((t) => !counted.has(t.full)) }))
        .filter((s) => s.children.length);
      if (mcp.moreTools && !mcp.listsAll) servers.push({ name: 'not listed', children: [{ name: mcp.moreTools.count + ' more', value: mcp.moreTools.value }] });
      return withChildren(servers, { name: 'MCP tools (loaded)', note: mcp.listsAll ? NOTES.loadedUnknown : NOTES.loaded });
    }
    case 'MCP tools (deferred)': {
      // Per tool where /context lists the deferred tools, else one tile per server.
      const servers = mcp.servers.filter((s) => s.deferred.count).flatMap(/** @returns {TreeNode[]} */ (s) => {
        const group = { name: s.name, ref: serverRef(s.name) };
        if (!s.deferred.tools.length) return [{ ...group, name: s.name + ' · ' + s.deferred.count + ' tools', value: s.deferred.value }];
        const children = s.deferred.tools.filter((t) => !live?.loaded.has(t.full));
        return children.length ? [{ ...group, children }] : [];
      });
      return withChildren(servers, { note: NOTES.deferred });
    }
    case 'Messages': { // a Skill call names the skill as the model wrote it: point it at the listed skill it means
      /**
       * @param {TreeNode} l
       * @returns {TreeNode}
       */
      const callRef = (l) => (l.ref?.startsWith('skill:') ? { ...l, ref: skillRef(l.ref.slice(6)) } : l);
      const parts = c.parts?.map((p) => (p.children ? { ...p, children: p.children.map((g) => (g.children ? { ...g, children: g.children.map(callRef) } : callRef(g))) } : p));
      return parts ? { ...node, children: parts, note: live?.exact ? NOTES.messagesExact : NOTES.messagesEstimated } : node;
    }
    case 'Tools loaded this session':
      return { ...node, children: byGroup((c.loaded ?? []).map((t) => { const [group, name] = toolGroup(t.full); return { group, name, full: t.full, ref: 'tool:' + t.full, value: t.value }; }), serverRef),
        note: live?.exact ? NOTES.toolsLoadedExact : NOTES.toolsLoadedEstimated };
    case 'Other at start': return { ...node, note: live?.start ? NOTES.atStartPartial : NOTES.atStart };
    case 'At start': return { ...node, note: NOTES.agentAtStart };
    case 'Skills': // per skill from the first request's listing, else (no listing line recognized) from /context
      return withChildren(c.children?.some((l) => l.ref?.startsWith('skill:')) ? c.children : skills.map((g) => ({ ...g, children: g.children.map((l) => (l.unlisted ? l : { ...l, ref: skillRef(l.full) })) })));
    case 'Memory files': return withChildren(memory);
    case 'Custom agents': return withChildren(agents);
    default: return withChildren(c.children ?? []);
  }
}

// Sidebar sections: { title, hue, note, off, rows: [{ name, title, value, ref, ...flags }] }. `off` marks rows that are
// not tokens in context; rowSize and rowTitle read the flags.
/**
 * @param {LiveCategory[]} cats
 * @param {Live | null} live
 * @param {History | null} history
 * @param {TrackedAgent[]} agents
 * @param {SkillRef} skillRef
 * @param {Ctx} ctx
 * @returns {Section[]}
 */
function sidebarSections(cats, live, history, agents, skillRef, ctx) {
  const { mcp, skills } = ctx;
  /** @type {Section[]} */
  const sections = [];
  /**
   * @param {string} title
   * @param {number} hue
   * @param {Row[]} rows
   * @param {string} [note]
   * @param {Partial<Section>} [extra]
   */
  const add = (title, hue, rows, note, extra) => { if (rows.length) sections.push({ title, hue, note, rows, ...extra }); };
  // The summary prints the categories from the nodes, with their notes (copyOfNodes).
  /**
   * @param {(name: string) => boolean} pick
   * @returns {Row[]}
   */
  const catRows = (pick) => cats.filter((c) => c.value > 0 && pick(c.name)).sort(byValue)
    .map((c) => (isDeferredCategory(c.name) ? { name: c.name, title: NOTES.deferred, value: c.value, ifLoaded: true } : { name: c.name, value: c.value }));
  add('Categories', 210, catRows((n) => !outOfContext(n)), undefined, { copyOfNodes: true });
  add('Not in context', 210, catRows(outOfContext), 'Room left in the window, and tools that are available but not loaded. None of this counts toward the total.', { copyOfNodes: true, off: true });
  if (live) {
    const rows = messageParts(live).flatMap((m) => (m.children
      ? m.children.map((g) => ({ name: 'Tool calls › ' + serverLabel(g.name), title: g.name, value: sumLeaves([g]), ref: g.ref })) : [{ name: m.name, value: m.value }])).sort(byValue); // a bucket
    add('Messages', 330, rows, live.exact
      ? 'This conversation so far. The total is exact; how it divides over these rows is a close estimate.'
      : 'This conversation so far, estimated from the text of the transcript (it has no exact token counts yet).');
  }
  add('Subagents', 280, agentRows(agents, ctx.windowSize), 'The context of each subagent of this session, nested ones (↳) under the agent that started them: each has its own window, apart from this one. On the live page, pick one in the header to see its treemap.');
  const split = mcpSplit(live, ctx), servers = split ?? mcp.servers;
  // A size from a tool's definition rather than /context is `estimated`.
  /**
   * @param {(s: McpServer) => McpTool[]} pick
   * @returns {Row[]}
   */
  const serverRows = (pick) => servers.map((s) => ({ s, tools: pick(s) })).filter((x) => x.tools.length)
    .map(({ s, tools }) => {
      const n = tools.filter((t) => t.estimated).length;
      return { ...serverRow(s.name, tools.length, sum(tools)), ...(n && { estimatedTools: n }) };
    }).sort(byValue);
  /**
   * @param {(s: McpServer) => McpTool[]} pick
   * @returns {Row[]}
   */
  const toolRows = (pick) => servers.flatMap((s) => pick(s).map((t) => ({ name: t.name + ' (' + s.name.replace(/^claude_ai_/, '') + ')', title: t.full, value: t.value, ref: 'tool:' + t.full, ...(t.estimated && { estimatedTools: 1 }) })))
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
  add('Heaviest skills', 55, skills.flatMap((g) => g.children.filter((c) => !c.unlisted))
    .map((c) => ({ name: c.name, value: c.value, ref: skillRef(c.full) })).sort(byValue).slice(0, 12));
  if (history) sections.push(...usageSections(history, findUnused(history, servers, ctx), skillRef, !split && mcp.guessed));
  return sections;
}
// One row per subagent, as subagentsOf lists them (each nested agent after its parent, marked ↳ and indented by depth):
// whether it finished (✓) or still runs (●), its name, effort and task, and its context now; its title spells the
// status out, with its share of the window, its type and the agent that started it. `agent` names it for the page, which opens its treemap.
/**
 * @param {TrackedAgent[]} agents
 * @param {number} windowSize
 * @returns {Row[]}
 */
const agentRows = (agents, windowSize) => agents.map(({ agent: a, live, total }) => ({
  name: nesting(a.depth) + (a.finished ? '✓ ' : '● ') + [a.name, a.effort, a.description].filter(Boolean).join(' · '), value: total, agent: a.id,
  title: a.name + ': ' + (a.finished ? 'finished' : 'running') + (a.effort ? ', ' + a.effort + ' effort' : '') + ', '
    + (live.exact ? '' : '≈') + pct(total, windowSize) + ' of the window' + (a.agentType && a.agentType !== a.name ? ' · ' + a.agentType : '')
    + (a.parent ? ' · started by ' + (agents.find((t) => t.agent.id === a.parent)?.agent.name ?? a.parent) : '') }));
// A size as a share of the window.
/**
 * @param {number} n
 * @param {number} windowSize
 */
const pct = (n, windowSize) => Math.round(100 * n / windowSize) + '%';
// The mark of a nested agent: none at depth 1, else ↳ after two non-breaking spaces per level below the first nested one.
/** @param {number} depth */
const nesting = (depth) => (depth > 1 ? '\u00a0\u00a0'.repeat(depth - 2) + '↳ ' : '');
/**
 * @param {History} history
 * @param {Unused} u
 * @param {SkillRef} skillRef
 * @param {boolean} guessed
 * @returns {Section[]}
 */
function usageSections(history, u, skillRef, guessed) {
  const scope = 'in ' + history.sessions + ' sessions ' + (history.scope === 'all' ? 'across all projects' : 'of this project')
    + (history.days ? ' from the last ' + history.days + ' days' : '');
  const hint = history.scope === 'all' ? '' : ' Ones used only in other projects show up here too; run with --history all to count those.';
  /** @type {Section[]} */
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
/**
 * @param {Live | null} live
 * @param {Inputs} inputs
 * @returns {{ code: string, text: string, restart: boolean }[]}
 */
function snapshotDrift(live, { ctx: { meta }, tx, sessionFile, freshFlag }) {
  if (!live) return [];
  const out = [];
  // /context names the model as the transcript does, perhaps with a suffix such as "[1m]"; the window is its own.
  const contextModel = String(meta.Model ?? '').replace(/\[.*\]$/, '').trim();
  if (live.model && contextModel && live.model !== contextModel)
    out.push({ code: 'model', restart: false, text: 'model changed since /context (was ' + meta.Model + '): the window size may differ; run /context, then the treemap again' });
  // After /clear the server shows the new session; with no recorded first request, its start still comes from /context.
  if (tx.file && sessionFile && tx.file !== sessionFile && !live.start)
    out.push({ code: 'clear', restart: false, text: 'following the session /clear started; start categories from the earlier /context' });
  if (tx.entries && !freshFlag && tx.entries.findLastIndex(isContextOutput) > tx.snapshotAt)
    out.push({ code: 'context', restart: true, text: 'newer /context output: run with --serve again to use it' });
  return out;
}

// The inputs of the page model of a transcript other than the session's, the one /context describes: the session's,
// with what describes it rather than that transcript left out. Its deferred tools, MCP servers, skills and history are
// not the session's that /context lists; nor are the fixed categories, so its start is its recorded first request,
// else one tile ("At start"). The session's skill listing still names where a skill it calls comes from
// (skillListing). The /context snapshot is the session's, so the view does not drift from it.
/**
 * @param {Inputs} inputs the session's
 * @param {Partial<Inputs> & { tx: Inputs['tx'], picker: Picker }} own what the view has of its own
 * @returns {Inputs}
 */
function otherInputs(inputs, own) {
  const { ctx } = inputs;
  return {
    ...inputs, history: null, sessionFile: own.tx.file, freshFlag: true, foreign: true, skillListing: inputs.skillListing ?? ctx.skills, ...own,
    ctx: { ...ctx, meta: {}, categories: ctx.categories.filter((c) => c.name === 'Messages' || isEmptyCategory(c.name)), skills: [],
      mcp: { listsAll: false, guessed: false, servers: [], moreTools: null, moreServers: null } },
  };
}
// A subagent's page model: of the session's, or of an earlier session's (`inputs` from earlierInputs).
/**
 * @param {TrackedAgent} t
 * @param {Inputs} inputs its session's
 * @param {Picker} picker the picker, from the current session's page model
 * @returns {Inputs}
 */
export const agentInputs = (t, inputs, picker) => otherInputs(inputs, { tx: t.tx, agent: t, picker });
// An earlier session's page model: its transcript and subagents (readEarlier), under the id the picker lists it by.
/**
 * @param {string} id
 * @param {{ tx: Inputs['tx'], agents: TrackedAgent[] }} session
 * @param {Inputs} inputs the current session's
 * @param {Picker} picker the picker, from the current session's page model
 * @returns {Inputs}
 */
export const earlierInputs = (id, { tx, agents }, inputs, picker) => otherInputs(inputs, { tx, agents, earlier: id, picker });

// The page model for the session as `live` describes it (or for the /context snapshot alone, without one).
// Everything from /context and the history scan is fixed; only `live` changes as the session goes on.
/**
 * @param {Live | null} live
 * @param {Inputs} inputs
 * @returns {{ data: Data, warnings: string[], restart: boolean }}
 */
export function buildData(live, inputs) {
  const { ctx, history, fresh, editor, agents, agent } = inputs, { categories, skills, meta, windowSize } = ctx;
  /** @param {Live} l @param {number} total */
  const share = (l, total) => (l.exact ? '' : '≈') + fmt(total) + ' (' + pct(total, windowSize) + ')';
  const { cats, used, counted, warnings = [] } = live ? liveCategories(live, inputs) : { cats: categories, used: 0, counted: new Set() }; // used: shown only with live
  // What the page's picker lists: the session, its subagents and the earlier sessions; any other view has it from the session's.
  /** @type {Picker} */
  const picker = inputs.picker ?? {
    main: live ? { model: live.model ?? meta.Model ?? null, effort: live.effort, usage: share(live, used) } : { model: meta.Model ?? null, effort: null, usage: meta.Tokens },
    agents: agents.map(({ agent: a, live: l, total }) => ({ id: a.id, name: a.name, description: a.description, finished: a.finished,
      model: l.model ?? a.model, effort: a.effort ?? l.effort, parent: a.parent, depth: a.depth, usage: share(l, total) })),
    sessions: inputs.sessions ?? [],
  };
  const details = new Map(live?.details), skillRef = addSkillDetails(details, inputs.skillListing ?? skills);
  /** @param {string} t */
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const drift = snapshotDrift(live, inputs);
  // The version of Claude Code that sent the first request the start is split from; its hover says so.
  const startSplit = live?.start && (live.startInfo.version ? 'Claude Code ' + live.startInfo.version : 'start split from the first request');
  // The model, its effort and the session's status are in the picker; the header has what else describes the figures.
  const data = {
    header: live ? [...(inputs.earlier ? ['earlier session, not live'] : []), ...(startSplit ? [startSplit] : []), ...drift.map((d) => d.text)] : [fresh ? 'fresh session' : 'saved /context output'],
    // Hover text for header items, by their text; not in the summary.
    headerNotes: { ...(startSplit && { [startSplit]: (live.startInfo.version ? 'The version of Claude Code that sent the first request, which the start is split from. ' : '') + NOTES.startSplit }) },
    // The used total and the window, shown over the sidebar's context bar rather than in the header.
    usage: live ? (live.exact ? '' : '≈') + fmt(used) + ' / ' + fmt(windowSize) + ' (' + pct(used, windowSize) + ')' : meta.Tokens,
    asOf: live?.time ? (live.exact ? 'exact, last reply at ' : 'estimated, transcript at ') + hhmm(live.time) : '',
    // The session in the picker.
    main: picker.main,
    viewNote: agent ? NOTES.agentView : inputs.earlier ? NOTES.earlierView : '',
    nodes: cats.map((c) => categoryNode(c, live, counted, skillRef, ctx)),
    sidebar: [...warnings.map((note) => ({ title: 'Check the start split', hue: 0, note, rows: [] })), ...sidebarSections(cats, live, history, agents, skillRef, ctx)],
    // What a click on a tile or row shows, by the id its `ref` (or a tool's `full` name) points at; not in the summary.
    details: Object.fromEntries(details),
    editor, // URL scheme for opening skill folders, or null
    // The subagents and earlier sessions the page can switch to, and the ones it shows (null: the current session, and
    // no subagent); not in the summary.
    agents: picker.agents,
    sessions: picker.sessions,
    session: inputs.earlier ?? null,
    agent: agent?.agent.id ?? null,
    project: inputs.project ?? null,
  };
  return { data, warnings, restart: drift.some((d) => d.restart) };
}
// The page model as short Markdown, printed after the path so Claude can report the numbers without reading the page.
// The categories are the top level of the treemap; the other sidebar sections carry the breakdowns.
/**
 * @param {Data} data
 * @returns {string}
 */
export function summary({ header, usage, asOf, main, nodes, sidebar }) {
  /** @param {CategoryNode} n */
  const nodeLine = (n) => '- ' + n.name + ': ' + rowSize({ value: n.value, ifLoaded: n.deferred }) + (n.note ? ' (' + n.note + ')' : '');
  const out = ['# Context treemap', [main.model, main.effort && main.effort + ' effort', usage, asOf, ...header].filter(Boolean).join(' · '), 'Sizes are tokens unless a section says otherwise.',
    '', '## Categories', ...nodes.filter((n) => !n.deferred && !n.empty).map(nodeLine)];
  const off = nodes.filter((n) => n.deferred || n.empty);
  if (off.length) out.push('', '## Not in context', sidebar.find((s) => s.off)?.note ?? 'None of this counts toward the total.', ...off.map(nodeLine));
  for (const s of sidebar.filter((s) => !s.copyOfNodes)) {
    out.push('', ...(s.title ? ['## ' + s.title] : []), ...(s.note ? [s.note] : []),
      ...s.rows.map((r) => { const title = rowTitle(r); return '- ' + r.name + ': ' + rowSize(r) + (r.name.includes(title) ? '' : ' (' + title + ')'); }));
  }
  return out.join('\n');
}
