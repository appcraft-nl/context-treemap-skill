// The session's subagents as the page shows them: each one's transcript, read as it grows, and what it holds now.
import { liveSession } from './messages.mjs';
import { readEntries, subagentsOf } from './transcript.mjs';
import { sum, sumLeaves } from './util.mjs';
/** @import { Live, ServedTx, TrackedAgent } from './types.js' */

// Returns agents(sessionFile): the session's subagents (subagentsOf), each with its transcript (`tx`) and the session it
// describes (`live`). Like the server's own transcript, each is read from where the last call left off, and from the
// start when it was rewritten; `live` is rebuilt only when lines were added. Agents of another session are dropped.
/** @returns {(sessionFile: string) => TrackedAgent[]} */
export function agentTracker() {
  /** @type {Map<string, TrackedAgent>} */
  let seen = new Map();
  return function agents(sessionFile) {
    /** @type {Map<string, TrackedAgent>} */
    const next = new Map();
    for (const agent of subagentsOf(sessionFile)) {
      let t = seen.get(agent.file);
      const fresh = !t;
      if (!t) {
        /** @type {ServedTx} */
        const tx = { file: agent.file, entries: [], offset: 0, snapshotAt: -1 };
        t = { agent, tx, live: liveSession([], { agent: true }), total: 0 };
      }
      t.agent = agent;
      try {
        let r = readEntries(agent.file, t.tx.offset);
        if (r.size < t.tx.offset) { t.tx.entries = []; r = readEntries(agent.file, 0); }
        if (r.entries.length || fresh) {
          t.tx.entries.push(...r.entries); t.tx.offset = r.next;
          t.live = liveSession(t.tx.entries, { agent: true }); t.total = totalOf(t.live);
        }
      } catch {} // gone, or mid-write: the next call reads it again
      next.set(agent.file, t);
    }
    seen = next;
    return [...next.values()];
  };
}
// What an agent's context holds now: exact from its last reply, else the estimated split.
/**
 * @param {Live} live
 * @returns {number}
 */
const totalOf = (live) => (live.exact ? live.total : sum(Object.values(live.buckets), (v) => v) + sumLeaves(live.tools));
