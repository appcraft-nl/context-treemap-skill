// A provider's subagents as the page follows them. Each transcript is read as it grows and its analysis is cached.
import { readMore, readTranscript } from './jsonl.ts';
import type { PickerAgent, Provider, SessionRef, ServedTx, SessionView, Subagent, TrackedAgent, ViewInputs } from './types.d.ts';

export const pickerAgent = ({ id, name, description, finished, parent, depth }: Subagent): PickerAgent => ({ id, name, description, finished, parent, depth });

export function agentTracker<T, I extends ViewInputs<T>>(provider: Provider<T,I>): (session: SessionRef) => TrackedAgent<T>[] {
  let seen: Map<string, TrackedAgent<T>> = new Map();
  return function agents(session) {
    const next: Map<string, TrackedAgent<T>> = new Map();
    for (const agent of provider.listAgents(session)) {
      let t = seen.get(agent.file);
      const fresh = !t;
      if (!t) {
        const tx: ServedTx = { file: agent.file, entries: [], offset: 0 };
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
// Read another session with its own subagents.
export function readEarlier<T, I extends ViewInputs<T>>(provider: Provider<T,I>, session: SessionRef, track: (session: SessionRef) => TrackedAgent<T>[] = agentTracker(provider)): SessionView<T> {
  const tx: ServedTx = { file: session.file, entries: [], offset: 0 };
  readTranscript(tx, session.file);
  return { session, tx, live: provider.analyze(tx.entries), agents: track(session) };
}
