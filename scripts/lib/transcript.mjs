import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
/** @import { Block, Entry, Tx } from './types.js' */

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
export function jsonlFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...jsonlFiles(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
/** @returns {string | null} */
export function sessionTranscript() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id || !existsSync(projectsRoot)) return null;
  const local = join(projectDir(process.cwd()), id + '.jsonl');
  if (existsSync(local)) return local;
  for (const d of readdirSync(projectsRoot)) { const p = join(projectsRoot, d, id + '.jsonl'); if (existsSync(p)) return p; }
  return null;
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
