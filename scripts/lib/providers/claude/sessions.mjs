// The project's sessions, the transcripts in one folder: following /clear to the newest, listing the earlier ones that
// the live page's picker offers next to the current one, and reading one to show it. Both read a transcript's head
// (headReader), which they share.
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { clipLine, firstLine } from '../../content.mjs';
import { subagentsOf, typedText } from './transcript.mjs';
import { readEntries } from '../../jsonl.mjs';
import { openSessions } from './open-sessions.mjs';
/** @import { SessionOption } from '../../types.js' */
/** @import { Entry } from './types.js' */

// The transcripts listed: the ones written to last, ordered by when they started. A project can hold hundreds.
const MAX_SESSIONS = 30;
// Where the first prompt is looked for: past the records Claude Code writes ahead of it, but not the whole transcript;
// further only when the first line does not end within it (a large paste).
const HEAD_BYTES = 256 * 1024, HEAD_MAX_BYTES = 8 * 1024 * 1024;
// How often the folder is listed again though no file was added: other sessions write their prompts and grow.
const RELIST_MS = 10e3;

// /clear starts a new session with a transcript of its own, in the same folder, whose derived-from record names the
// session it came from. `transcriptChain(since)` returns currentTranscript(file): the newest transcript in the chain that
// `file` starts, among the transcripts written since `since`. The folder holds every transcript of the project: it is
// listed only when a file was added or one was still starting, and each file's head is read once (headOf).
/**
 * @param {number} since
 * @param {HeadOf} [headOf]
 * @returns {(file: string) => string}
 */
export function transcriptChain(since, headOf = headReader()) {
  /** @type {Map<string, string[]>} */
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
      let st;
      try { st = statSync(join(dir, name)); } catch { continue; } // gone, or mid-rename: the next listing tries it again
      if (st.mtimeMs < since) { clearedFrom.set(name, []); continue; }
      const head = headOf(join(dir, name), st.size);
      // The record comes before the first message; until one is there, the file may still be starting.
      if (!head || (!head.from.length && !head.started)) { recheck = true; continue; }
      clearedFrom.set(name, head.from.filter((s) => s.via === 'clear').map((s) => s.id));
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

// Returns earlierSessions(current): the other transcripts in the folder of `current`, newest first. The folder is
// listed again when a file was added (its mtime), `current` changed or RELIST_MS passed; while the list is the same,
// the same array is returned. Each transcript's head is read by headOf, and its subagents again only when it was
// written to. Left out: a transcript without a prompt (one that is still starting, or holds only records) and one
// another session started as a subprocess, such as the `claude -p /context` this script runs.
/**
 * @param {HeadOf} [headOf]
 * @returns {(current: string) => SessionOption[]}
 */
export function sessionLister(headOf = headReader()) {
  /** @type {Map<string, { mtime: number, agents: SessionOption['agents'] }>} */
  const agentsOf = new Map(); // file -> its subagents, as of when it was last written
  let seen = '', listedAt = 0, shape = '', /** @type {SessionOption[]} */ list = [];
  return function earlierSessions(current) {
    const dir = dirname(current);
    let mtime = 0;
    try { mtime = statSync(dir).mtimeMs; } catch { return list; }
    const open = openSessions();
    open.delete(basename(current, '.jsonl'));
    const openStamp = [...open].sort().map(id => {
      try {
        const st = statSync(join(dir, id + '.jsonl'));
        return id + ':' + st.mtimeMs + ':' + st.size;
      } catch { return ''; }
    }).join(',');
    const stamp = current + '|' + mtime + '|' + openStamp;
    if (seen === stamp && Date.now() - listedAt < RELIST_MS) return list;
    seen = stamp; listedAt = Date.now();
    /** @type {{ file: string, mtime: number, size: number }[]} */
    const files = [];
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (!name.endsWith('.jsonl') || file === current) continue;
      try { const st = statSync(file); if (st.isFile()) files.push({ file, mtime: st.mtimeMs, size: st.size }); } catch {}
    }
    /** @type {SessionOption[]} */
    const out = [];
    let historical = 0;
    for (const f of files.sort((a, b) => b.mtime - a.mtime)) {
      const id = basename(f.file, '.jsonl'), isOpen = open.has(id);
      if (!isOpen && historical >= MAX_SESSIONS) continue;
      const head = headOf(f.file, f.size);
      if (!head || (!head.prompt && !isOpen) || head.from.some((s) => s.via === 'subprocess')) continue;
      let a = agentsOf.get(f.file);
      if (a?.mtime !== f.mtime) agentsOf.set(f.file, a = { mtime: f.mtime,
        agents: subagentsOf(f.file).map(({ id, name, description, finished, parent, depth }) => ({ id, name, description, finished, parent, depth })) });
      out.push({ id, time: head.time, prompt: head.prompt || id, size: f.size, agents: a.agents, ...(isOpen && { open: true }) });
      if (!isOpen) historical++;
    }
    out.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? '') || a.id.localeCompare(b.id));
    const now = JSON.stringify(out);
    if (now !== shape) { shape = now; list = out; }
    return list;
  };
}
// What a transcript's head says: the sessions it was derived from and how (its derived-from record: 'clear',
// 'subprocess'), whether a message was written yet, when it started, and its first prompt ('' while it has none).
/** @typedef {{ from: { via?: string, id: string }[], started: boolean, time: string | null, prompt: string }} Head */
/** @typedef {(file: string, size: number) => Head | null} HeadOf */
// Returns headOf(file, size): its head (null when it can't be read), read once it has a prompt or another session
// started it as a subprocess, and again only when it grew until then (`size`).
/** @returns {HeadOf} */
export function headReader() {
  /** @type {Map<string, { size: number, head: Head | null }>} */
  const heads = new Map();
  return function headOf(file, size) {
    let h = heads.get(file);
    const settled = h?.head && (h.head.prompt || h.head.from.some((s) => s.via === 'subprocess'));
    if (!h || (!settled && h.size !== size)) heads.set(file, h = { size, head: readHead(file, size) });
    return h.head;
  };
}
/**
 * @param {string} file
 * @param {number} size
 * @returns {Head | null}
 */
function readHead(file, size) {
  let entries;
  try {
    entries = readEntries(file, 0, HEAD_BYTES).entries;
    if (!entries.length && size > HEAD_BYTES) entries = readEntries(file, 0, HEAD_MAX_BYTES).entries;
  } catch { return null; }
  const via = entries.find((e) => e.type === 'derived-from');
  let prompt = '';
  for (const o of entries) if ((prompt = promptOf(o))) break;
  return {
    from: Array.isArray(via?.sessions) ? via.sessions : [],
    started: entries.some((e) => e.type === 'user' || e.type === 'assistant'),
    time: entries.find((e) => e.timestamp)?.timestamp ?? null,
    prompt,
  };
}
// Commands that steer the session rather than ask for something: a session that /clear started is named by the
// prompt after it.
const SESSION_COMMANDS = new Set(['clear', 'resume', 'model', 'effort', 'fast', 'context', 'cost', 'status', 'config', 'help', 'login', 'logout', 'exit']);
// What the user typed, if `o` is a prompt: its first line, a slash command with its arguments or a !command (see
// typedText); '' for anything else, and for a command that only steers the session.
/**
 * @param {Entry} o
 * @returns {string}
 */
export function promptOf(o) {
  if (o.type !== 'user' || o.isSidechain) return '';
  const c = o.message?.content;
  const texts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')) : [];
  for (const t of texts) {
    const typed = typedText(o, t);
    if (SESSION_COMMANDS.has(typed.match(/^\/(\S+)/)?.[1] ?? '')) return '';
    const line = typed && firstLine(typed);
    if (line) return clipLine(line, PROMPT_CHARS);
  }
  return '';
}
const PROMPT_CHARS = 80;
