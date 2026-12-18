// The session's subagents as the page shows them: each one's transcript, read as it grows, and what it holds now.
import { liveSession } from './messages.mjs';
import { statSync } from 'node:fs';
import { readMore, subagentsOf } from './transcript.mjs';
import { sum, sumLeaves } from './util.mjs';
/** @import { Live, ServedTx, TrackedAgent } from './types.js' */

// Returns agents(sessionFile): the session's subagents (subagentsOf), each with its transcript (`tx`) and the session it
// describes (`live`). Like the server's own transcript, each is read from where the last call left off, and from the
// start when it was rewritten: not at all while its size is what was read. `live` is rebuilt only when lines were
// added. An agent's meta is read again only when it changed. Agents of another session are dropped.
/** @returns {(sessionFile: string) => TrackedAgent[]} */
export function agentTracker() {
  /** @type {Map<string, TrackedAgent>} */
  let seen = new Map();
  /** @type {Parameters<typeof subagentsOf>[1]} */
  const metas = new Map();
  return function agents(sessionFile) {
    /** @type {Map<string, TrackedAgent>} */
    const next = new Map();
    for (const agent of subagentsOf(sessionFile, metas)) {
      let t = seen.get(agent.file);
      const fresh = !t;
      if (!t) {
        /** @type {ServedTx} */
        const tx = { file: agent.file, entries: [], offset: 0, snapshotAt: -1 };
        t = { agent, tx, live: liveSession([], { agent: true }), total: 0 };
      }
      t.agent = agent;
      try {
        const added = (fresh || statSync(agent.file).size !== t.tx.offset) && readMore(t.tx, agent.file);
        if (added || fresh) {
          t.live = liveSession(t.tx.entries, { agent: true }); t.total = totalOf(t.live);
        }
      } catch {} // gone, or mid-write: the next call reads it again
      next.set(agent.file, t);
    }
    seen = next;
    for (const path of metas.keys()) if (!next.has(path.replace(/\.meta\.json$/, '.jsonl'))) metas.delete(path);
    return [...next.values()];
  };
}
// What an agent's context holds now: exact from its last reply, else the estimated split.
/**
 * @param {Live} live
 * @returns {number}
 */
const totalOf = (live) => (live.exact ? live.total : sum(Object.values(live.buckets), (v) => v) + sumLeaves(live.tools));
