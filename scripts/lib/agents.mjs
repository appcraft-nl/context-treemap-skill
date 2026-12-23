// A provider's subagents as the page follows them. Each transcript is read as it grows and its analysis is cached.
import { readMore, readTranscript } from './jsonl.mjs';
/** @import { Provider, SessionRef, ServedTx, SessionView, TrackedAgent, ViewInputs } from './types.js' */

/**
 * @template T
 * @template {ViewInputs<T>} I
 * @param {Provider<T,I>} provider
 * @returns {(session: SessionRef) => TrackedAgent<T>[]}
 */
export function agentTracker(provider) {
  /** @type {Map<string, TrackedAgent<T>>} */
  let seen = new Map();
  return function agents(session) {
    /** @type {Map<string, TrackedAgent<T>>} */
    const next = new Map();
    for (const agent of provider.listAgents(session)) {
      let t = seen.get(agent.file);
      const fresh = !t;
      if (!t) {
        /** @type {ServedTx} */
        const tx = { file: agent.file, entries: [], offset: 0 };
        t = { agent, tx, live: provider.analyze([], { agent: true }), total: 0 };
      }
      t.agent = agent;
      try {
        const added = readMore(t.tx, agent.file);
        if (added || fresh) {
          t.live = provider.analyze(t.tx.entries, { agent: true }); t.total = provider.totalOf(t.live);
        }
      } catch {} // gone, or mid-write: the next call reads it again
      next.set(agent.file, t);
    }
    seen = next;
    return [...next.values()];
  };
}
/**
 * Read another session with its own subagents.
 * @template T
 * @template {ViewInputs<T>} I
 * @param {Provider<T,I>} provider
 * @param {SessionRef} session
 * @param {(session: SessionRef) => TrackedAgent<T>[]} [track]
 * @returns {SessionView<T>}
 */
export function readEarlier(provider, session, track = agentTracker(provider)) {
  /** @type {ServedTx} */
  const tx = { file: session.file, entries: [], offset: 0 };
  readTranscript(tx, session.file);
  return { session, tx, live: provider.analyze(tx.entries), agents: track(session) };
}
