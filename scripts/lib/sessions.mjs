// The project's earlier sessions, which the live page's picker offers next to the current one: listing them, and
// reading one to show it.
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentTracker } from './agents.mjs';
import { clipLine, firstLine } from './content.mjs';
import { liveSession } from './messages.mjs';
import { readEntries, readTranscript, subagentsOf, typedText } from './transcript.mjs';
/** @import { Entry, Live, ServedTx, SessionOption, TrackedAgent } from './types.js' */

// The transcripts listed: the ones written to last, ordered by when they started. A project can hold hundreds.
const MAX_SESSIONS = 30;
// Where the first prompt is looked for: past the records Claude Code writes ahead of it, but not the whole transcript;
// further only when the first line does not end within it (a large paste).
const HEAD_BYTES = 256 * 1024, HEAD_MAX_BYTES = 8 * 1024 * 1024;
// How often the folder is listed again though no file was added: other sessions write their prompts and grow.
const RELIST_MS = 10e3;

// Returns earlierSessions(current): the other transcripts in the folder of `current`, newest first. The folder is
// listed again when a file was added (its mtime), `current` changed or RELIST_MS passed; while the list is the same,
// the same array is returned. Each transcript's head is read once it has a prompt (again only when it grew until
// then), and its subagents again only when it was written to. Left out: a transcript without a prompt (one that is
// still starting, or holds only records) and one another session started as a subprocess, such as the
// `claude -p /context` this script runs.
/** @returns {(current: string) => SessionOption[]} */
export function sessionLister() {
  /** @type {Map<string, { size: number, head: Head | 'subprocess' | null }>} */
  const heads = new Map(); // file -> what its head says (null: no prompt yet), at what size
  /** @type {Map<string, { mtime: number, agents: SessionOption['agents'] }>} */
  const agentsOf = new Map(); // file -> its subagents, as of when it was last written
  let seen = '', listedAt = 0, shape = '', /** @type {SessionOption[]} */ list = [];
  return function earlierSessions(current) {
    const dir = dirname(current);
    let mtime = 0;
    try { mtime = statSync(dir).mtimeMs; } catch { return list; }
    if (seen === current + '|' + mtime && Date.now() - listedAt < RELIST_MS) return list;
    seen = current + '|' + mtime; listedAt = Date.now();
    /** @type {{ file: string, mtime: number, size: number }[]} */
    const files = [];
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (!name.endsWith('.jsonl') || file === current) continue;
      try { const st = statSync(file); if (st.isFile()) files.push({ file, mtime: st.mtimeMs, size: st.size }); } catch {}
    }
    /** @type {SessionOption[]} */
    const out = [];
    for (const f of files.sort((a, b) => b.mtime - a.mtime)) {
      if (out.length === MAX_SESSIONS) break;
      let h = heads.get(f.file);
      if (!h || (!h.head && h.size !== f.size)) heads.set(f.file, h = { size: f.size, head: headOf(f.file, f.size) });
      if (!h.head || h.head === 'subprocess') continue;
      let a = agentsOf.get(f.file);
      if (a?.mtime !== f.mtime) agentsOf.set(f.file, a = { mtime: f.mtime,
        agents: subagentsOf(f.file).map(({ id, name, description, finished, parent, depth }) => ({ id, name, description, finished, parent, depth })) });
      out.push({ ...h.head, size: f.size, agents: a.agents });
    }
    out.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? '') || a.id.localeCompare(b.id));
    const now = JSON.stringify(out);
    if (now !== shape) { shape = now; list = out; }
    return list;
  };
}
/** @typedef {Omit<SessionOption, 'size' | 'agents'>} Head */
// A transcript's id, when it started and its first prompt; null when its head has no prompt yet, 'subprocess' for one
// another session started.
/**
 * @param {string} file
 * @param {number} size
 * @returns {Head | 'subprocess' | null}
 */
function headOf(file, size) {
  let entries;
  try {
    entries = readEntries(file, 0, HEAD_BYTES).entries;
    if (!entries.length && size > HEAD_BYTES) entries = readEntries(file, 0, HEAD_MAX_BYTES).entries;
  } catch { return null; }
  /** @param {Entry} e */
  const bySubprocess = (e) => e.type === 'derived-from' && Array.isArray(e.sessions) && e.sessions.some((/** @type {{ via?: string }} */ s) => s.via === 'subprocess');
  if (entries.some(bySubprocess)) return 'subprocess';
  for (const o of entries) {
    const prompt = promptOf(o);
    if (prompt) return { id: basename(file, '.jsonl'), time: entries.find((e) => e.timestamp)?.timestamp ?? null, prompt };
  }
  return null;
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

// An earlier session as the page shows it: its transcript, the session it describes and its subagents, read once.
/**
 * @param {string} file
 * @returns {{ tx: ServedTx, live: Live, agents: TrackedAgent[] }}
 */
export function readEarlier(file) {
  /** @type {ServedTx} */
  const tx = { file, entries: [], offset: 0, snapshotAt: -1 };
  readTranscript(tx, file);
  return { tx, live: liveSession(tx.entries), agents: agentTracker()(file) };
}
