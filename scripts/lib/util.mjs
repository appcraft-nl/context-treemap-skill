// Numbers, names and nodes for the model, and walking a folder.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
/** @import { Dirent } from 'node:fs' */
/** @import { Block, GroupedRow, TreeNode } from './types.js' */
// The files under `dir`, depth first in directory order. `keep` sees every entry, folders included: a folder it drops is
// not entered.
/**
 * @param {string} dir
 * @param {(e: Dirent) => boolean} [keep]
 * @returns {Generator<string>}
 */
export function* walkFiles(dir, keep = () => true) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!keep(e)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(p, keep);
    else if (e.isFile()) yield p;
  }
}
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
export const sumLeaves = (nodes) => nodes.reduce((s, n) => s + (n.children ? sumLeaves(n.children) : n.value), 0);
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
  const walk = (n) => (n.children ? { ...n, children: n.children.map(walk) } : { ...n, value: Math.round(n.value * total / s) });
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
