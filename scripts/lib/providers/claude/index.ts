// Claude Code adapter. Its /context baseline and request-delta analysis remain specific to Claude transcripts.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { contextModel, runContext } from './context.ts';
import { contentItem, contentList, tileItems } from './content.ts';
import { scanHistory } from './history.ts';
import { pickerAgent } from '../../agents.ts';
import { RECHECK_ENV, besideState } from '../../instance.ts';
import { liveSession } from './messages.ts';
import { agentInputs, buildData, earlierInputs, missingServers } from './model.ts';
import { headReader, sessionLister, transcriptChain } from './sessions.ts';
import { timeline } from './timeline.ts';
import { isContextOutput, sessionTranscript, subagentsOf } from './transcript.ts';
import { sum, sumLeaves } from '../../util.ts';
import type { Baseline, PrepareOptions, Provider, SessionRef, ViewInputs } from '../../types.d.ts';
import type { Inputs, Live } from './types.d.ts';

const refOf = (file: string): SessionRef => ({ provider: 'claude', id: basename(file, '.jsonl'), file, cwd: null });

export function claudeProvider(): Provider<Live,Inputs> {
  const headOf = headReader(), sessions = sessionLister(headOf), currentTranscript = transcriptChain(Date.now(), headOf);
  const metas: Parameters<typeof subagentsOf>[1] = new Map();
  return {
    name: 'claude',
    identity: () => process.env.CLAUDE_CODE_SESSION_ID,
    findSession(id, current) {
      if (!id || id.includes('/') || id.includes('\\')) return null;
      const local = current && join(dirname(current.file), id + '.jsonl');
      const file = local && existsSync(local) ? local : sessionTranscript(id);
      return file ? refOf(file) : null;
    },
    listSessions: (session, agents) => sessions(session.file, agents.map(({ agent }) => pickerAgent(agent))),
    listAgents(session) {
      const agents = subagentsOf(session.file, metas), paths = new Set(agents.map((a) => a.file));
      for (const path of metas.keys()) if (!paths.has(path.replace(/\.meta\.json$/, '.jsonl'))) metas.delete(path);
      return agents;
    },
    follow(session) {
      const file = currentTranscript(session.file);
      return file === session.file ? session : refOf(file);
    },
    handover: (file) => existsSync(file) ? refOf(file) : null,
    analyze: liveSession,
    totalOf: (live) => live.exact ? live.total : sum(Object.values(live.buckets), (v) => v) + sumLeaves(live.tools),
    prepare,
    buildData,
    earlierInputs,
    agentInputs,
    timeline,
    content(live, key, index, startedBy) {
      const items = tileItems(live, key);
      if (index == null) return items.length ? contentList(items, startedBy) : null;
      const item = items[index];
      return item ? contentItem(item, startedBy) : null;
    },
  };
}

async function prepare(base: ViewInputs<Live>, { input, explicitSession, freshFlag, isServer, statePath, historyScope, days }: PrepareOptions) {
  const { tx } = base, contextPath = besideState(statePath, '.context.json');
  const cwd = tx.entries?.find((o) => typeof o.cwd === 'string')?.cwd;
  const projectCwd = explicitSession ? (cwd && isAbsolute(cwd) ? cwd : null) : process.cwd();
  let md, fresh = false, snapshotAt = -1;
  if (input === '-') md = readFileSync(0, 'utf8');
  else if (input) md = readFileSync(input, 'utf8');
  else {
    if (tx.entries && !freshFlag) snapshotAt = tx.entries.findLastIndex(isContextOutput);
    if (snapshotAt >= 0) md = (tx.entries?.[snapshotAt].message?.content as string);
    else if (isServer && existsSync(contextPath)) { md = readFileSync(contextPath, 'utf8'); fresh = true; }
    else {
      process.stderr.write('Running `claude -p /context` for the fixed categories …\n');
      md = runContext(projectCwd); fresh = true;
    }
  }
  const history = scanHistory(historyScope, days, explicitSession && tx.file ? dirname(tx.file) : undefined);
  md = await md;
  const ctx = contextModel(md);
  if (!ctx) throw new Error('Could not find the "Estimated usage by category" table in the input.');
  const inputs = { ...base, ctx, history, fresh, freshFlag, snapshotAt, projectCwd, sessionFile: tx.file, project: cwd ? basename(cwd) : base.project };
  return { inputs, baseline: baseline(md, inputs) };
}

// A fresh /context run may miss a slow MCP server. Retry in the background only while a server is missing, and
// cache the successful baseline by the live server's current conversation identity.
function baseline(md: string, inputs: Inputs): Baseline<Live,Inputs> {
  return {
    save(statePath) {
      if (!inputs.fresh) return;
      const path = besideState(statePath, '.context.json');
      writeFileSync(path + '.tmp', md); renameSync(path + '.tmp', path);
    },
    async recheck({ statePath, current, handingOver, publish }) {
      const RECHECKS = 2, RECHECK_TTL = 60 * 60 * 1000, waitMs = Number(process.env[RECHECK_ENV]) || 20e3;
      const path = besideState(statePath(), '.rechecked.json');
      const missing = () => { const { live, inputs } = current(); return missingServers(live, inputs); };
      try {
        const done = JSON.parse(readFileSync(path, 'utf8'));
        if (done.missing === JSON.stringify(missing().sort()) && Date.now() - done.time < RECHECK_TTL) return;
      } catch {} // none yet
      for (let i = 0; i < RECHECKS && missing().length; i++) {
        await new Promise((r) => setTimeout(r, waitMs).unref());
        if (handingOver()) return;
        const text = await runContext(inputs.projectCwd).catch(() => null), ctx = text && contextModel(text);
        if (handingOver()) return;
        if (!ctx) continue;
        const names = new Set(ctx.mcp.servers.map((s) => s.name));
        if (inputs.ctx.mcp.servers.every((s) => names.has(s.name)) && missing().some((n) => names.has(n))) {
          md = text; this.save(statePath()); inputs.ctx = ctx; publish();
        }
      }
      if (missing().length) writeFileSync(path, JSON.stringify({ missing: JSON.stringify(missing().sort()), time: Date.now() }));
    },
  };
}
