// Codex adapter: the recorded thread supplies its baseline as well as its visible timeline.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { analyze, content } from './context.ts';
import { scanHistory } from './history.ts';
import { buildData } from './model.ts';
import { findSession, listAgents, listSessions } from './sessions.ts';
import { timeline } from './transcript.ts';
import type { CodexLive } from './context.ts';
import type { Provider, ViewInputs } from '../../types.d.ts';

export function codexProvider(): Provider<CodexLive,ViewInputs<CodexLive>> {
  return {
    name: 'codex',
    identity: () => process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID,
    findSession: (id) => findSession(id),
    listSessions: (session) => listSessions(session),
    listAgents: (session) => listAgents(session),
    // Archiving can move the same thread to a new path. Forks and other child threads have independent views.
    follow: (session) => existsSync(session.file) ? session : findSession(session.id) ?? session,
    analyze,
    totalOf: (live) => live.total ?? 0,
    async prepare(base, { historyScope, days, session }) {
      return { inputs: { ...base, history: scanHistory(historyScope, days, session) } };
    },
    buildData,
    earlierInputs(id, { session, tx, agents }, inputs, picker) {
      return { ...inputs, tx, agents, agent: null, earlier: id, project: session.cwd ? basename(session.cwd) : inputs.project, picker, history: null };
    },
    agentInputs(agent, inputs, picker) {
      return { ...inputs, tx: agent.tx, agent, picker, history: null };
    },
    timeline,
    content,
  };
}
