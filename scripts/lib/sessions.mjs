// The project's earlier sessions, which the live page's picker offers next to the current one: listing them, and
// reading one to show it.
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentTracker } from './agents.mjs';
import { liveSession } from './messages.mjs';
import { clipLine, firstLine } from './content.mjs';
import { commandOf, readEntries, readTranscript, subagentsOf } from './transcript.mjs';
/** @import { Entry, Live, ServedTx, SessionOption, TrackedAgent } from './types.js' */

// The transcripts listed: the ones written to last, ordered by when they started. A project can hold hundreds.
const MAX_SESSIONS = 30;
// Where the first prompt is looked for: past the records Claude Code writes ahead of it, but not the whole transcript.
const HEAD_BYTES = 256 * 1024;

// Returns earlierSessions(current): the other transcripts in the folder of `current`, newest first. The folder is
// listed again only when a file was added (its mtime) or `current` changed; until then, the same array is returned.
// Each transcript's head is read once it has a prompt (again only when it grew until then), and its subagents again
// only when it was written to. A transcript without a prompt (one that is still starting, or holds only records) is
// left out.
/** @returns {(current: string) => SessionOption[]} */
export function sessionLister() {
  /** @type {Map<string, { size: number, head: Omit<SessionOption, 'size' | 'agents'> | null }>} */
  const heads = new Map(); // file -> what its head says (null: no prompt yet), at what size
  /** @type {Map<string, { mtime: number, agents: SessionOption['agents'] }>} */
  const agentsOf = new Map(); // file -> its subagents, as of when it was last written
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
      let h = heads.get(f.file);
      if (!h || (!h.head && h.size !== f.size)) heads.set(f.file, h = { size: f.size, head: headOf(f.file) });
      if (!h.head) continue;
      let a = agentsOf.get(f.file);
      if (a?.mtime !== f.mtime) agentsOf.set(f.file, a = { mtime: f.mtime,
        agents: subagentsOf(f.file).map(({ id, name, description, finished, parent, depth }) => ({ id, name, description, finished, parent, depth })) });
      out.push({ ...h.head, size: f.size, agents: a.agents });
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
    const command = commandOf(t);
    if (command) return clipLine(('/' + command.name + ' ' + command.args).trim(), PROMPT_CHARS);
    if (/^\s*<(local-command|system-reminder|command-message)/.test(t)) continue;
    const line = firstLine(t);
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
