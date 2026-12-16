// Numbers, names and nodes, shared by the model and (as source, see page()) the browser page.
// Tokens are estimated as ≈ chars/4 for text and ~1.5k per image wherever the API's own counts aren't available.
/** @import { Block, GroupedRow, TreeNode } from './types.js' */
/**
 * @param {any} c a string, a content block or an array of them
 * @returns {number}
 */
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
/**
 * @param {string | number} s
 * @returns {number}
 */
export const num = (s) => {
  const m = String(s).replace(/[~,\s]/g, '').match(/^([\d.]+)([km]?)/i);
  return m ? Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1)) : 0;
};
/**
 * @param {number} n
 * @returns {string}
 */
export const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n)));
/**
 * @param {any[]} xs
 * @param {(x: any) => number} [f] the number of each (default: its value)
 * @returns {number}
 */
export const sum = (xs, f = (x) => x.value) => xs.reduce((s, x) => s + f(x), 0);
// The value at `k`, first set to `make()` if there is none.
/**
 * @template K, V
 * @param {Map<K, V>} m
 * @param {K} k
 * @param {() => V} make
 * @returns {V}
 */
export const getOrInsert = (m, k, make) => { let v = m.get(k); if (v === undefined) m.set(k, v = make()); return v; };
// Rows without a value sort as NaN, which the sort treats as equal.
/**
 * @param {{ value?: number }} a
 * @param {{ value?: number }} b
 * @returns {number}
 */
export const byValue = (a, b) => /** @type {number} */ (b.value) - /** @type {number} */ (a.value);
/**
 * @param {TreeNode[]} nodes
 * @returns {number}
 */
export const sumLeaves = (nodes) => nodes.reduce((s, n) => s + (n.children ? sumLeaves(n.children) : /** @type {number} */ (n.value)), 0);
/**
 * @param {string} name
 * @returns {string}
 */
export const serverLabel = (name) => name.replace(/^claude_ai_/, 'claude.ai › ');
// Scale the leaves under `nodes` so they add up to `total`: a tile then always matches the category total it stands for.
/**
 * @template {TreeNode} T
 * @param {T[]} nodes
 * @param {number} total
 * @returns {T[]}
 */
export function scaleTo(nodes, total) {
  const s = sumLeaves(nodes);
  if (!s || Math.abs(s - total) < 1) return nodes;
  /**
   * @template {TreeNode} N
   * @param {N} n
   * @returns {N}
   */
  const walk = (n) => (n.children ? { ...n, children: n.children.map(walk) } : { ...n, value: Math.round(/** @type {number} */ (n.value) * total / s) });
  return nodes.map(walk);
}

// The skill a Skill tool call invoked, if any: those calls are split per skill.
/**
 * @param {Block} b
 * @returns {string | undefined}
 */
export const skillOf = (b) => (b.name === 'Skill' && b.input?.skill) || undefined;
const SKILLS_GROUP = 'skills';
// Group and name of a tool: "mcp__server__tool" -> [server, tool]; a skill call -> ["skills", skill]; else built-in.
/**
 * @param {string} name
 * @param {string} [skill]
 * @returns {[string, string]}
 */
export function toolGroup(name, skill) {
  if (skill) return [SKILLS_GROUP, skill];
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? [m[1], m[2]] : ['built-in', name];
}
// The details id of a tool group that is an MCP server (its `mcp__<id>__` prefix), else undefined: the other groups
// tool rows fall into are these.
const NOT_SERVERS = new Set(['built-in', SKILLS_GROUP, 'system message']);
/**
 * @param {string} group
 * @returns {string | undefined}
 */
export const serverRef = (group) => (NOT_SERVERS.has(group) ? undefined : 'server:' + group);
// A server's name as its instructions give it ("claude.ai Notes") -> the id in its tool names ("claude_ai_Notes").
/**
 * @param {string} display
 * @returns {string}
 */
export const serverId = (display) => display.trim().replace(/[^A-Za-z0-9_-]/g, '_');
// Rows carrying a `group` -> [{ name: group, ref, children: rows }] in first-seen order, with rows without one left as
// they are; `ref` names a group's details (serverRef for tool rows, whose groups are servers).
/**
 * @param {GroupedRow[]} rows
 * @param {(group: string) => string | undefined} [ref]
 * @returns {TreeNode[]}
 */
export function byGroup(rows, ref = () => undefined) {
  const groups = new Map(), out = [];
  for (const { group, ...row } of rows) {
    if (group === undefined) { out.push(row); continue; }
    if (!groups.has(group)) { groups.set(group, { name: group, ref: ref(group), children: [] }); out.push(groups.get(group)); }
    groups.get(group).children.push(row);
  }
  return out;
}
