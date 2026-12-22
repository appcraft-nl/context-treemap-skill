// Codex adapter: the recorded thread supplies its baseline as well as its visible timeline.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { analyze, content } from './context.mjs';
import { scanHistory } from './history.mjs';
import { buildData } from './model.mjs';
import { findSession, listAgents, listSessions } from './sessions.mjs';
import { timeline } from './transcript.mjs';
/** @import { CodexLive } from './context.mjs' */
/** @import { Provider, ViewInputs } from '../../types.js' */

/** @returns {Provider<CodexLive,ViewInputs<CodexLive>>} */
export function codexProvider() {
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
