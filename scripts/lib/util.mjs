// Numbers, names and nodes, shared by the model and (as source, see page()) the browser page.
// Tokens are estimated as ≈ chars/4 for text and ~1.5k per image wherever the API's own counts aren't available.
export const estTok = (c) => {
  if (c == null) return 0;
  if (typeof c === 'string') return Math.ceil(c.length / 4);
  if (Array.isArray(c)) return c.reduce((s, b) => s + estTok(b), 0);
  if (c.type === 'text') return estTok(c.text);
  if (c.type === 'image') return 1500;
  if (c.type === 'tool_reference') return 0;
  return Math.ceil(JSON.stringify(c).length / 4);
};
// "17.7k" / "~1,234" / "2.1m" -> number
export const num = (s) => {
  const m = String(s).replace(/[~,\s]/g, '').match(/^([\d.]+)([km]?)/i);
  return m ? Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1)) : 0;
};
export const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n)));
export const sum = (xs, f = (x) => x.value) => xs.reduce((s, x) => s + f(x), 0);
export const byValue = (a, b) => b.value - a.value;
export const sumLeaves = (nodes) => nodes.reduce((s, n) => s + (n.children ? sumLeaves(n.children) : n.value), 0);
export const serverLabel = (name) => name.replace(/^claude_ai_/, 'claude.ai › ');
// Scale the leaves under `nodes` so they add up to `total`: a tile then always matches the category total it stands for.
export function scaleTo(nodes, total) {
  const s = sumLeaves(nodes);
  if (!s || Math.abs(s - total) < 1) return nodes;
  const walk = (n) => (n.children ? { ...n, children: n.children.map(walk) } : { ...n, value: Math.round(n.value * total / s) });
  return nodes.map(walk);
}

// The skill a Skill tool call invoked, if any: those calls are split per skill.
export const skillOf = (b) => (b.name === 'Skill' && b.input?.skill) || undefined;
const SKILLS_GROUP = 'skills';
// Group and name of a tool: "mcp__server__tool" -> [server, tool]; a skill call -> ["skills", skill]; else built-in.
export function toolGroup(name, skill) {
  if (skill) return [SKILLS_GROUP, skill];
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? [m[1], m[2]] : ['built-in', name];
}
// The details id of a tool group that is an MCP server (its `mcp__<id>__` prefix), else undefined: the other groups
// tool rows fall into are these.
const NOT_SERVERS = new Set(['built-in', SKILLS_GROUP, 'system message']);
export const serverRef = (group) => (NOT_SERVERS.has(group) ? undefined : 'server:' + group);
// A server's name as its instructions give it ("claude.ai Notes") -> the id in its tool names ("claude_ai_Notes").
export const serverId = (display) => display.trim().replace(/[^A-Za-z0-9_-]/g, '_');
// Rows carrying a `group` -> [{ name: group, ref, children: rows }] in first-seen order, with rows without one left as
// they are; `ref` names a group's details (serverRef for tool rows, whose groups are servers).
export function byGroup(rows, ref = () => undefined) {
  const groups = new Map(), out = [];
  for (const { group, ...row } of rows) {
    if (group === undefined) { out.push(row); continue; }
    if (!groups.has(group)) { groups.set(group, { name: group, ref: ref(group), children: [] }); out.push(groups.get(group)); }
    groups.get(group).children.push(row);
  }
  return out;
}
