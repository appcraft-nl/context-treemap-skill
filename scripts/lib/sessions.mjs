// The project's earlier sessions, which the live page's picker offers next to the current one: listing them, and
// reading one to show it.
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentTracker } from './agents.mjs';
import { liveSession } from './messages.mjs';
import { readEntries, readTranscript, subagentsOf } from './transcript.mjs';
/** @import { Entry, Live, ServedTx, SessionOption, TrackedAgent } from './types.js' */

// The transcripts listed: the ones written to last, ordered by when they started. A project can hold hundreds.
const MAX_SESSIONS = 30;
// Where the first prompt is looked for: past the records Claude Code writes ahead of it, but not the whole transcript.
const HEAD_BYTES = 256 * 1024;

// Returns earlierSessions(current): the other transcripts in the folder of `current`, newest first. The folder is
// listed again only when a file was added (its mtime) or `current` changed, and each transcript's head is read once;
// until either happens, the same array is returned. A transcript without a prompt (one that is still starting, or holds
// only records) is left out.
/** @returns {(current: string) => SessionOption[]} */
export function sessionLister() {
  /** @type {Map<string, Omit<SessionOption, 'size' | 'agents'> | null>} */
  const heads = new Map(); // file -> what its head says, or null while it has no prompt
  let seen = '', /** @type {SessionOption[]} */ list = [];
  return function earlierSessions(current) {
    const dir = dirname(current);
    let mtime = 0;
    try { mtime = statSync(dir).mtimeMs; } catch { return list; }
    if (seen === current + '|' + mtime) return list;
    seen = current + '|' + mtime;
    /** @type {{ file: string, mtime: number, size: number }[]} */
    const files = [];
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (!name.endsWith('.jsonl') || file === current) continue;
      try { const st = statSync(file); if (st.isFile()) files.push({ file, mtime: st.mtimeMs, size: st.size }); } catch {}
    }
    /** @type {SessionOption[]} */
    const out = [];
    for (const f of files.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SESSIONS)) {
      let head = heads.get(f.file);
      if (!head) { head = headOf(f.file); if (head) heads.set(f.file, head); }
      if (!head) continue;
      const agents = subagentsOf(f.file).map(({ id, name, description, finished, parent, depth }) => ({ id, name, description, finished, parent, depth }));
      out.push({ ...head, size: f.size, agents });
    }
    list = out.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? '') || a.id.localeCompare(b.id));
    return list;
  };
}
// A transcript's id, when it started and its first prompt; null when its head has no prompt yet.
/**
 * @param {string} file
 * @returns {Omit<SessionOption, 'size' | 'agents'> | null}
 */
function headOf(file) {
  let entries;
  try { entries = readEntries(file, 0, HEAD_BYTES).entries; } catch { return null; }
  for (const o of entries) {
    const prompt = promptOf(o);
    if (prompt) return { id: basename(file, '.jsonl'), time: entries.find((e) => e.timestamp)?.timestamp ?? null, prompt };
  }
  return null;
}
// What the user typed, if `o` is a prompt: its first line, or a slash command with its arguments. Not what Claude Code
// adds in their name (caveats, command output, reminders, a compaction summary).
/**
 * @param {Entry} o
 * @returns {string}
 */
export function promptOf(o) {
  if (o.type !== 'user' || o.isMeta || o.isSidechain || o.isCompactSummary) return '';
  const c = o.message?.content;
  const texts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')) : [];
  for (const t of texts) {
    const command = t.match(/<command-name>\/?([^<]*)<\/command-name>/);
    if (command) return clip('/' + command[1].trim() + ' ' + (t.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? '').trim());
    if (/^\s*<(local-command|system-reminder|command-message)/.test(t)) continue;
    const line = t.split('\n').map((l) => l.trim()).find(Boolean);
    if (line) return clip(line);
  }
  return '';
}
/** @param {string} t */
const clip = (t, n = 80) => { t = t.trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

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
