import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getOrInsert, walkFiles } from './util.mjs';
/** @import { Block, Entry, ServedTx, Subagent, Tx } from './types.js' */

// Transcripts: finding the session's, reading them as JSONL, following /clear, and what their entries hold.
export const projectsRoot = join(homedir(), '.claude', 'projects');
/**
 * @param {string} cwd
 * @returns {string}
 */
export const projectDir = (cwd) => join(projectsRoot, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
/**
 * @param {string} dir
 * @returns {string[]}
 */
export const jsonlFiles = (dir) => [...walkFiles(dir, (e) => e.isDirectory() || e.name.endsWith('.jsonl'))];
/** @returns {string | null} */
export function sessionTranscript() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id || !existsSync(projectsRoot)) return null;
  const local = join(projectDir(process.cwd()), id + '.jsonl');
  if (existsSync(local)) return local;
  for (const d of readdirSync(projectsRoot)) { const p = join(projectsRoot, d, id + '.jsonl'); if (existsSync(p)) return p; }
  return null;
}
// The subagents of the session whose transcript is `file`: each writes a transcript of its own to
// <session>/subagents/agent-<id>.jsonl, with what Claude Code knows of it (name, type, task, model, effort, the Agent
// call that started it) in agent-<id>.meta.json.
// An agent can start agents of its own: they are in the same folder, and their meta names the parent (parentAgentId).
// Listed as a tree, each agent right after its parent, in the order they started; `depth` is 1 for an agent the session
// started. An agent whose parent isn't there is listed at the top, and one whose meta can't be read by its id.
// `metas`: the metas read before, by path, with their mtime and size: one that didn't change is not read again.
/**
 * @param {string} file
 * @param {Map<string, { stamp: string, meta: Record<string, any> }>} [metas]
 * @returns {Subagent[]}
 */
export function subagentsOf(file, metas = new Map()) {
  const dir = join(dirname(file), basename(file, '.jsonl'), 'subagents');
  /** @type {{ agent: Subagent, born: number }[]} */
  const out = [];
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    const m = name.match(/^agent-(.+)\.jsonl$/);
    if (!m) continue;
    const path = join(dir, name);
    /** @type {Record<string, any>} */
    let meta = {};
    try {
      const metaPath = join(dir, 'agent-' + m[1] + '.meta.json'), st = statSync(metaPath), stamp = st.mtimeMs + ':' + st.size;
      let read = metas.get(metaPath);
      if (read?.stamp !== stamp) metas.set(metaPath, read = { stamp, meta: JSON.parse(readFileSync(metaPath, 'utf8')) });
      meta = read.meta;
    } catch {}
    let born = 0;
    try { born = statSync(path).birthtimeMs; } catch { continue; }
    const agentName = meta.name ?? meta.agentType ?? m[1];
    // A skill run as an agent is described as "/<name>": that names it again rather than its task.
    const task = typeof meta.description === 'string' ? meta.description.trim() : '';
    out.push({ born, agent: { id: m[1], file: path, name: agentName, description: task === agentName || task === '/' + agentName ? '' : task,
      agentType: meta.agentType ?? '', model: meta.model ?? null, finished: !!meta.finished, effort: meta.effort ?? null, toolUseId: meta.toolUseId ?? null,
      parent: typeof meta.parentAgentId === 'string' ? meta.parentAgentId : null, depth: 1 } });
  }
  const started = out.sort((a, b) => a.born - b.born || a.agent.id.localeCompare(b.agent.id)).map((x) => x.agent);
  // Each agent under its parent, or at the top when it names none, itself, or one that isn't listed.
  const ids = new Set(started.map((a) => a.id));
  for (const a of started) if (!a.parent || !ids.has(a.parent) || a.parent === a.id) a.parent = null;
  /** @type {Map<string | null, Subagent[]>} */
  const children = new Map();
  for (const a of started) getOrInsert(children, a.parent, () => []).push(a);
  /** @type {Subagent[]} */
  const tree = [];
  const placed = new Set();
  /**
   * @param {Subagent} a
   * @param {number} depth
   */
  const add = (a, depth) => {
    if (placed.has(a)) return;
    placed.add(a); tree.push(Object.assign(a, { depth }));
    for (const c of children.get(a.id) ?? []) add(c, depth + 1);
  };
  for (const a of children.get(null) ?? []) add(a, 1);
  for (const a of started) { // parents in a cycle: none leads to the top, so the first that started goes there
    if (placed.has(a)) continue;
    a.parent = null; add(a, 1);
  }
  return tree;
}
/**
 * @param {Buffer} buf
 * @returns {Entry[]}
 */
function parseLines(buf) { // complete JSONL lines -> entries, skipping any that don't parse
  const entries = [];
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  return entries;
}
// /clear starts a new session with a transcript of its own, in the same folder, whose derived-from record names the
// session it came from. `transcriptChain(since)` returns currentTranscript(file): the newest transcript in the chain that
// `file` starts, among the transcripts written since `since`. The folder holds every transcript of the project: it is
// listed only when a file was added or one was still starting, and each file's head is read once.
/**
 * @param {number} since
 * @returns {(file: string) => string}
 */
export function transcriptChain(since) {
  const clearedFrom = new Map(); // file name -> ids of the sessions it was cleared from (none for most)
  /** @type {string | null} */
  let dirSeen = null;
  let mtimeSeen = 0, recheck = false;
  /** @param {string} dir */
  function scan(dir) {
    const mtime = statSync(dir).mtimeMs;
    if (dir === dirSeen && mtime === mtimeSeen && !recheck) return;
    dirSeen = dir; mtimeSeen = mtime; recheck = false;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl') || clearedFrom.has(name)) continue;
      try {
        const path = join(dir, name);
        if (statSync(path).mtimeMs < since) { clearedFrom.set(name, []); continue; }
        const head = readEntries(path, 0, 16384).entries, via = head.find((e) => e.type === 'derived-from');
        // The record comes before the first message; until one is there, the file may still be starting.
        if (!via && !head.some((e) => e.type === 'user' || e.type === 'assistant')) { recheck = true; continue; }
        clearedFrom.set(name, /** @type {{ via?: string, id: string }[]} */ (via?.sessions ?? []).filter((s) => s.via === 'clear').map((s) => s.id));
      } catch {} // gone, or mid-rename: the next listing tries it again
    }
  }
  return function currentTranscript(file) {
    const dir = dirname(file);
    try { scan(dir); } catch { return file; }
    for (let steps = clearedFrom.size; steps--;) { // a chain can't be longer than the folder
      const id = basename(file, '.jsonl'), next = [...clearedFrom].find(([, from]) => from.includes(id))?.[0];
      if (!next) break;
      file = join(dir, next);
    }
    return file;
  };
}
// The entries of the complete lines after byte `from`, and the offset after the last of them. A line still being
// written has no newline yet: it is left for the next read, which is how --serve follows a growing transcript.
// `max` caps the bytes read, to look at a transcript's head.
/**
 * @param {string} file
 * @param {number} [from]
 * @param {number} [max]
 * @returns {{ entries: Entry[], next: number, size: number }}
 */
export function readEntries(file, from = 0, max = Infinity) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size, buf = Buffer.alloc(Math.max(0, Math.min(size - from, max)));
    if (buf.length) readSync(fd, buf, 0, buf.length, from);
    const end = buf.lastIndexOf(10) + 1;
    return { entries: parseLines(buf.subarray(0, end)), next: from + end, size };
  } finally {
    closeSync(fd);
  }
}
/**
 * @param {Entry} o
 * @returns {Block[]}
 */
export const contentOf = (o) => (o.isSidechain || !Array.isArray(o.message?.content) ? [] : o.message.content);
/**
 * @param {Entry} o
 * @returns {boolean}
 */
export const isContextOutput = (o) => o.type === 'user' && typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage');
// Names of the tools a ToolSearch result loaded (their full definitions join the context).
/**
 * @param {Block} b
 * @returns {string[]}
 */
export const loadedBy = (b) => (b.type === 'tool_result' && Array.isArray(b.content)
  ? b.content.filter((x) => x.type === 'tool_reference' && x.tool_name).map((x) => x.tool_name) : []);
// A slash command as a user entry records it: its name (without the slash) and arguments; null for other text.
/**
 * @param {string} text
 * @returns {{ name: string, args: string } | null}
 */
export function commandOf(text) {
  const name = text.match(/<command-name>\/?([^<]+)<\/command-name>/)?.[1].trim();
  return name ? { name, args: text.match(/<command-args>([^<]*)<\/command-args>/)?.[1].trim() ?? '' } : null;
}
// What the user typed, if `text` of user entry `o` is that: a slash command with its arguments, a !command, else the
// text itself; '' for text Claude Code sent in their name (a caveat, the output of a command or of !, a reminder). A
// meta entry or a compaction summary is Claude Code's whatever its text.
/**
 * @param {Entry} o
 * @param {string} text
 * @returns {string}
 */
export function typedText(o, text) {
  if (o.isMeta || o.isCompactSummary) return '';
  const command = commandOf(text);
  if (command) return ('/' + command.name + ' ' + command.args).trim();
  const bash = text.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bash) return '!' + bash[1].trim();
  return /^\s*<(local-command|system-reminder|command-message|bash-stdout|bash-stderr)/.test(text) ? '' : text;
}
// Attachments that are records for Claude Code itself rather than text sent to the model.
export const INTERNAL_ATTACHMENTS = new Set(['prompt_snapshot', 'deferred_tools_record']);
// Index just after the last compaction: everything earlier is no longer in context.
/**
 * @param {Entry[]} entries
 * @returns {number}
 */
export const contextStart = (entries) => entries.findLastIndex((o) => o.type === 'system' && o.subtype === 'compact_boundary') + 1;
// Reads `file` into `tx` (see the launcher's `tx`) from the start. A rewrite of the same transcript keeps its snapshot; another transcript has none.
/**
 * @param {Tx} tx
 * @param {string} file
 */
export function readTranscript(tx, file) {
  const { entries, next } = readEntries(file);
  Object.assign(tx, { snapshotAt: file === tx.file ? tx.snapshotAt : -1, file, entries, offset: next });
}
// Follows `file` from where `tx` left off: a file that is new to it, or rewritten (shorter), is read again from the start.
// Whether it read new entries.
/**
 * @param {ServedTx} tx
 * @param {string} file
 * @returns {boolean}
 */
export function readMore(tx, file) {
  const r = file === tx.file && readEntries(file, tx.offset);
  if (!r || r.size < tx.offset) { readTranscript(tx, file); return true; }
  if (!r.entries.length) return false;
  tx.entries.push(...r.entries); tx.offset = r.next;
  return true;
}
