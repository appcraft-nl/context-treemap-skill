// /context output: running `claude -p /context`, parsing its Markdown, and the model of its tables.
import { exec, execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { byGroup, getOrInsert, num } from '../../util.mjs';
/** @import { Group, LeafNode } from '../../types.js' */
/** @import { Category, Ctx, McpModel, McpServer, McpTool, Table } from './types.js' */

// The output of `claude -p /context`, a promise.
/** @param {string | null} [cwd] @returns {Promise<string>} */
export async function runContext(cwd = process.cwd()) {
  if (!cwd) throw new Error('The selected Claude session has no recorded working directory. A fresh /context measurement needs its workspace.');
  let available = false;
  try { available = statSync(cwd).isDirectory(); } catch {}
  if (!available) throw new Error('The selected Claude session’s working directory is unavailable: ' + cwd + '. A fresh /context measurement needs its workspace.');
  const opts = { cwd, encoding: 'utf8', maxBuffer: 64 << 20 };
  // On Windows an npm-installed `claude` is a .cmd shim, which only starts through a shell.
  // A single command string avoids Node's DEP0190 warning for args combined with `shell`.
  return (process.platform === 'win32' ? promisify(exec)('claude -p /context', opts) : promisify(execFile)('claude', ['-p', '/context'], opts))
    .then((r) => /** @type {string} */ (r.stdout)); // a string: the options give an encoding
}
// Markdown -> { meta: { Model, Tokens, … }, tables: { [section]: { headers, rows, more } } }.
// Interactive /context cuts long tables short with an "and N more" row; it becomes `more: { count, value }`.
/**
 * @param {string} text
 * @returns {{ meta: Record<string, string>, tables: Record<string, Table> }}
 */
function parseContext(text) {
  /** @type {Record<string, Table>} */
  const tables = {};
  /** @type {Record<string, string>} */
  const meta = {};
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
    const t = (tables[section] ??= { headers: null, tokens: '', rows: [], more: null });
    if (!t.headers) { t.headers = cells; t.tokens = cells.find((c) => /tokens/i.test(c)) ?? ''; continue; }
    const row = Object.fromEntries(t.headers.map((k, i) => [k, cells[i] ?? '']));
    const more = cells[0].match(/^and (\d+) more$/);
    if (more) t.more = { count: Number(more[1]), value: num(row[t.tokens] ?? '') };
    else t.rows.push(row);
  }
  return { meta, tables };
}
// The model of a /context output: { meta, tables, categories, windowSize, skills, memory, agents, mcp, toolSize,
// loadedTools }; null when the text has no category table.
/**
 * @param {string} text
 * @returns {Ctx | null}
 */
export function contextModel(text) {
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

// A detail table as groups of leaves; the "and N more" remainder becomes one more leaf, flagged `unlisted`.
/**
 * @param {Table | undefined} table
 * @param {string} groupKey
 * @param {string} nameKey
 * @param {(name: string) => string} [label]
 * @returns {Group<LeafNode>[]}
 */
function grouped(table, groupKey, nameKey, label = (s) => s) {
  if (!table) return [];
  const groups = /** @type {Group<LeafNode>[]} */ (byGroup(table.rows.map((r) => ({ group: r[groupKey] || 'other', name: label(r[nameKey]), full: r[nameKey], value: num(r[table.tokens]) }))));
  if (table.more) groups.push({ name: 'not listed', children: [{ name: table.more.count + ' more', value: table.more.value, unlisted: true }] });
  return groups;
}

// MCP servers, each as { name, loaded: tools, deferred: { tools, unsized, count, value } }, the same for both /context
// formats (`unsized`: the full names of deferred tools of unknown size, which mcpSplit adds; counted, but not in `value`):
// - interactive /context lists the loaded tools and only counts the deferred ones per server ("Other MCP tools, by
//   server"), so `deferred.tools` is empty and `count`/`value` come from that table;
// - `claude -p /context` lists every tool in one table (`listsAll`) and can't say which are loaded; with deferral on,
//   almost all are deferred (its loaded MCP total is usually tiny), so they are all treated as deferred (`guessed`).
/**
 * @param {Record<string, Table>} tables
 * @param {Category[]} categories
 * @returns {McpModel}
 */
function mcpModel(tables, categories) {
  const toolsTable = tables['MCP Tools'], deferredTable = tables['Other MCP tools, by server'];
  const listsAll = !deferredTable, guessed = listsAll && categories.some((c) => c.name === 'MCP tools (deferred)' && c.value > 0);
  /** @type {Map<string, McpServer>} */
  const servers = new Map();
  /**
   * @param {string} name
   * @returns {McpServer}
   */
  const server = (name) => getOrInsert(servers, name, () => ({ name, loaded: [], deferred: { tools: [], unsized: [], count: 0, value: 0 } }));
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
/**
 * @param {McpServer} s
 * @returns {McpTool[]}
 */
export function listedTools(s) { return [...s.loaded, ...s.deferred.tools]; } // every tool /context names, with its schema size
