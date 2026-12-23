// Numbers, names and nodes for the model, and walking a folder.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Dirent } from 'node:fs';
import type { GroupedRow, TreeNode } from './types.d.ts';
// The files under `dir`, depth first in directory order. `keep` sees every entry, folders included: a folder it drops is
// not entered.
export function* walkFiles(dir: string, keep: (e: Dirent) => boolean = () => true): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!keep(e)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(p, keep);
    else if (e.isFile()) yield p;
  }
}
// "17.7k" / "~1,234" / "2.1m" -> number
export const num = (s: string | number): number => {
  const m = String(s).replace(/[~,\s]/g, '').match(/^([\d.]+)([km]?)/i);
  return m ? Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1)) : 0;
};
// f: the number of each (default: its value)
export const sum = (xs: any[], f: (x: any) => number = (x) => x.value): number => xs.reduce((s, x) => s + f(x), 0);
// The value at `k`, first set to `make()` if there is none.
export const getOrInsert = <K, V>(m: Map<K, V>, k: K, make: () => V): V => { let v = m.get(k); if (v === undefined) m.set(k, v = make()); return v; };
// Newest sessions first, regardless of timestamp precision or offset. Unknown times follow dated sessions.
function sessionTime(time: string | null) {
  const ms = Date.parse(time ?? '');
  return Number.isNaN(ms) ? -Infinity : ms;
}
export function newestSessionFirst(a: { id: string, time: string | null }, b: { id: string, time: string | null }) {
  return sessionTime(b.time) - sessionTime(a.time) || a.id.localeCompare(b.id);
}
// Rows without a value sort as NaN, which the sort treats as equal.
export const byValue = (a: { value?: number }, b: { value?: number }): number => (b.value as number) - (a.value as number);
export const sumLeaves = (nodes: TreeNode[]): number => nodes.reduce((s, n) => s + (n.children ? sumLeaves(n.children) : n.value), 0);
// Scale the leaves under `nodes` so they add up to `total`: a tile then always matches the category total it stands for.
export function scaleTo<T extends TreeNode>(nodes: T[], total: number): T[] {
  const s = sumLeaves(nodes);
  if (!s || Math.abs(s - total) < 1) return nodes;
  const walk = <N extends TreeNode>(n: N): N => (n.children ? { ...n, children: n.children.map(walk) } : { ...n, value: Math.round(n.value * total / s) });
  return nodes.map(walk);
}

const SKILLS_GROUP = 'skills';
// Group and name of a tool: "mcp__server__tool" -> [server, tool]; a skill call -> ["skills", skill]; else built-in.
export function toolGroup(name: string, skill?: string): [string, string] {
  if (skill) return [SKILLS_GROUP, skill];
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? [m[1], m[2]] : ['built-in', name];
}
// The details id of a tool group that is an MCP server (its `mcp__<id>__` prefix), else undefined: the other groups
// tool rows fall into are these.
const NOT_SERVERS = new Set(['built-in', SKILLS_GROUP, 'system message']);
export const serverRef = (group: string): string | undefined => (NOT_SERVERS.has(group) ? undefined : 'server:' + group);
// A server's name as its instructions give it ("claude.ai Notes") -> the id in its tool names ("claude_ai_Notes").
export const serverId = (display: string): string => display.trim().replace(/[^A-Za-z0-9_-]/g, '_');
// Rows carrying a `group` -> [{ name: group, ref, children: rows }] in first-seen order, with rows without one left as
// they are; `ref` names a group's details (serverRef for tool rows, whose groups are servers).
export function byGroup(rows: GroupedRow[], ref: (group: string) => string | undefined = () => undefined): TreeNode[] {
  const groups = new Map(), out = [];
  for (const { group, ...row } of rows) {
    if (group === undefined) { out.push(row); continue; }
    if (!groups.has(group)) { groups.set(group, { name: group, ref: ref(group), children: [] }); out.push(groups.get(group)); }
    groups.get(group).children.push(row);
  }
  return out;
}
