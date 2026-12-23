// A local Codex thread is identified by session_meta.id, independent of the rollout's date directory or filename.
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readEntries } from '../../jsonl.ts';
import { firstLine, clipLine } from '../../content.ts';
import { promptOf } from './transcript.ts';
import { threadStartIndex } from './records.ts';
import { openSessionReader } from './open-sessions.ts';
import type { SessionOption, Subagent } from '../../types.d.ts';
export type CodexSessionRef = {provider: 'codex', id: string, file: string, cwd: string|null, workspaceRoots: string[], time: string|null, prompt: string, size: number,
mtime: number, archived: boolean, parent: string|null, forkedFrom: string|null, historyMode: string|null, startOrdinal: number|null,
name: string, agentType: string, model: string|null, effort: string|null };
export type Current = { id: string, cwd: string|null };
export type HistoryFilter = { cwd?: string|null, workspaceRoots?: string[], scope?: 'project'|'all'|'none', days?: number };
export type CurrentOptions = {id?: string, env?: NodeJS.ProcessEnv};
export type CachedHead = {stamp: string, ref: CodexSessionRef|null};
export type AgentStatus = {finished?: boolean, toolUseId?: string};
const MAX_HEADS = 4096;
const HEAD_BYTES = 256 * 1024, HEAD_LIMIT = 8 * 1024 * 1024;
const string = (s: unknown): string|null => typeof s === 'string' && s ? s : null;
function* rollouts(dir: string): Generator<string> {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* rollouts(path);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) yield path;
  }
}
function readHead(file: string, size: number, mtime: number, archived: boolean): CodexSessionRef|null {
  let entries;
  try {
    // Instructions and tool definitions can make the first few lines large. Read enough to find a prompt
    // without loading a multi-megabyte transcript for every picker row.
    let max = HEAD_BYTES;
    for (;;) {
      entries = readEntries(file, 0, max).entries;
      const start = entries.find((e) => e?.type === 'session_meta')?.payload?.subagent_history_start_ordinal ?? 0;
      if (entries.slice(threadStartIndex(entries, start)).some(promptOf) || max >= Math.min(size, HEAD_LIMIT)) break;
      max = Math.min(max * 4, HEAD_LIMIT);
    }
  } catch { return null; }
  const entry = entries.find((e) => e?.type === 'session_meta');
  const p = entry?.payload, id = string(p?.id);
  if (!id) return null;
  const spawn = p.source?.subagent?.thread_spawn;
  const parent = string(p.parent_thread_id) ?? string(spawn?.parent_thread_id);
  const startOrdinal = Number.isSafeInteger(p.subagent_history_start_ordinal) && p.subagent_history_start_ordinal >= 0 ? p.subagent_history_start_ordinal : null;
  const prompt = entries.slice(threadStartIndex(entries, startOrdinal)).map((r) => r && promptOf(r)).find(Boolean) ?? '';
  const context = entries.findLast((e) => e?.type === 'turn_context')?.payload;
  const roots = Array.isArray(p.runtime_workspace_roots) ? p.runtime_workspace_roots.filter((x: unknown) => typeof x === 'string') : [];
  return { provider: 'codex', id, file, cwd: string(p.cwd) ?? string(context?.cwd) ?? string(roots[0]), workspaceRoots: roots, time: string(p.timestamp) ?? string(entry?.timestamp), prompt: clipLine(firstLine(prompt), 80), size, mtime, archived,
    parent, forkedFrom: string(p.forked_from_id), historyMode: string(p.history_mode), startOrdinal, name: string(p.agent_nickname) ?? string(spawn?.agent_nickname) ?? string(spawn?.agent_role) ?? id,
    agentType: string(spawn?.agent_role) ?? string(p.agent_role) ?? '', model: string(context?.model) ?? string(p.model), effort: string(context?.effort) ?? string(p.effort) };
}
const newestFirst = (a: CodexSessionRef, b: CodexSessionRef) => (b.time ?? '').localeCompare(a.time ?? '') || a.id.localeCompare(b.id);
const project = (p: string|null|undefined) => p ? resolve(p) : null;
const sameProject = (a: string|null, b: string|null|undefined) => !!a && !!b && project(a) === project(b);
const inProject = (ref: CodexSessionRef, cwd: string|null|undefined, roots: string[] = []) => [ref.cwd, ...ref.workspaceRoots].some((path) => [cwd, ...roots].some((root) => sameProject(path, root)));

export function codexSessionIndex(home: string) {
  const openSessions = openSessionReader(home);
  const heads: Map<string, CachedHead> = new Map();
  const pickerLists: Map<string, {shape: string, items: SessionOption[]}> = new Map();
  const agentStatuses: Map<string, {stamp: string, statuses: Map<string, AgentStatus>}> = new Map();
  let latest: Map<string,CodexSessionRef> = new Map();
  let scannedAt = 0;
  function scan(reuse: boolean = false): Map<string,CodexSessionRef> {
    if (reuse && Date.now() - scannedAt < 500) return latest;
    const refs: Map<string,CodexSessionRef> = new Map();
    const seen = new Set();
    for (const archived of [false, true]) {
      for (const file of rollouts(join(home, archived ? 'archived_sessions' : 'sessions'))) {
        let stat;
        try { stat = statSync(file); } catch { continue; }
        seen.add(file);
        const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let head = heads.get(file);
        if (head?.stamp !== stamp) head = { stamp, ref: readHead(file, stat.size, stat.mtimeMs, archived) };
        heads.delete(file); heads.set(file, head);
        const ref = head.ref;
        if (!ref) continue;
        // If a move/copy temporarily leaves two rollouts for the same ID, prefer the active one.
        const previous = refs.get(ref.id);
        if (!previous || previous.archived === ref.archived && (ref.mtime > previous.mtime || ref.mtime === previous.mtime && ref.file < previous.file)) refs.set(ref.id, ref);
      }
    }
    for (const file of heads.keys()) if (!seen.has(file)) heads.delete(file);
    while (heads.size > MAX_HEADS) heads.delete((heads.keys().next().value as string));
    latest = refs; scannedAt = Date.now();
    return refs;
  }
  const find = (id: string) => scan().get(id) ?? null;
  function findCurrent(options: CurrentOptions = {}) {
    const env = options.env ?? process.env, id = options.id ?? (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID);
    return id ? find(id) : null;
  }
  function references({ cwd, workspaceRoots, scope = 'all', days = 0 }: HistoryFilter): CodexSessionRef[] {
    if (scope === 'none') return [];
    const since = days > 0 ? Date.now() - days * 86400e3 : -Infinity;
    return [...scan().values()].filter((r) => r.mtime >= since && (scope === 'all' || inProject(r, cwd, workspaceRoots))).sort(newestFirst);
  }
  function listSessions(current: Current, reuse: boolean = false): SessionOption[] {
    const refs = scan(reuse), root = refs.get(current.id);
    const open = openSessions();
    const isOpen = (r: CodexSessionRef) => !r.archived && open.has(r.id);
    const children = childrenOf(refs);
    const items = [...refs.values()].filter((r) => r.id === current.id || (!r.parent && inProject(r, root?.cwd ?? current.cwd, root?.workspaceRoots)))
      .sort(newestFirst).map((r) => ({ id: r.id, time: r.time, prompt: r.prompt || r.name, size: r.size, ...((r.id === current.id || isOpen(r)) && { open: true }),
        agents: descendants(children, r.id).map(({ id, name, description, finished, parent, depth }) => ({ id, name, description, finished, parent, depth })) }));
    const shape = JSON.stringify(items), old = pickerLists.get(current.id);
    if (old?.shape === shape) return old.items;
    pickerLists.set(current.id, { shape, items });
    if (pickerLists.size > 64) pickerLists.delete((pickerLists.keys().next().value as string));
    return items;
  }
  function statuses(parent: CodexSessionRef) {
    const stamp = `${parent.file}:${parent.size}:${parent.mtime}`, old = agentStatuses.get(parent.id);
    if (old?.stamp === stamp) return old.statuses;
    const value = readAgentStatuses(parent.file);
    agentStatuses.delete(parent.id); agentStatuses.set(parent.id, { stamp, statuses: value });
    if (agentStatuses.size > 64) agentStatuses.delete((agentStatuses.keys().next().value as string));
    return value;
  }
  function listAgents(current: Current, reuse: boolean = false): Subagent[] {
    const refs = scan(reuse), agents = descendants(childrenOf(refs), current.id);
    for (const agent of agents) {
      const parent = refs.get(agent.parent ?? current.id);
      if (!parent) continue;
      const status = statuses(parent).get(agent.id);
      if (status?.finished !== undefined) agent.finished = status.finished;
      if (status?.toolUseId) agent.toolUseId = status.toolUseId;
    }
    return agents;
  }
  return { find, findCurrent, references, listSessions, listAgents };
}
function readAgentStatuses(file: string): Map<string, AgentStatus> {
  const result: Map<string, AgentStatus> = new Map();
  let records;
  try { records = readEntries(file).entries; } catch { return result; }
  for (const record of records) {
    if (record?.type !== 'event_msg') continue;
    const p = record.payload ?? {}, i = p.item;
    if (p.type === 'item_completed' && i?.type === 'SubAgentActivity' && typeof i.agent_thread_id === 'string') {
      const id = i.agent_thread_id, status = result.get(id) ?? {};
      if (i.kind === 'started') Object.assign(status, { finished: false, toolUseId: string(i.id) ?? undefined });
      if (i.kind === 'completed') status.finished = true;
      result.set(id, status);
    }
    if (p.type === 'item_completed' && ['CollabAgentToolCall', 'collabAgentToolCall'].includes(i?.type)) {
      const ids = i.receiver_thread_ids ?? i.receiverThreadIds;
      if (Array.isArray(ids) && ['spawn', 'spawn_agent', 'close', 'close_agent', 'resume', 'resume_agent'].includes(i.tool)) {
        for (const id of ids) {
          if (typeof id !== 'string') continue;
          const status = result.get(id) ?? {};
          if (['spawn', 'spawn_agent'].includes(i.tool)) Object.assign(status, { finished: false, toolUseId: string(i.id) ?? undefined });
          else status.finished = ['close', 'close_agent'].includes(i.tool);
          result.set(id, status);
        }
      }
    }
    if (p.type === 'collab_agent_spawn_end' && typeof p.new_agent_id === 'string') result.set(p.new_agent_id, { finished: false, toolUseId: string(p.call_id) ?? undefined });
  }
  return result;
}
function childrenOf(refs: Map<string,CodexSessionRef>): Map<string,CodexSessionRef[]> {
  const children: Map<string,CodexSessionRef[]> = new Map();
  for (const ref of [...refs.values()].sort((a, b) => (a.time ?? '').localeCompare(b.time ?? '') || a.id.localeCompare(b.id))) {
    if (!ref.parent) continue;
    const group = children.get(ref.parent) ?? []; group.push(ref); children.set(ref.parent, group);
  }
  return children;
}
function descendants(children: Map<string,CodexSessionRef[]>, root: string): Subagent[] {
  const out: Subagent[] = [];
  const visited = new Set([root]);
  function add(parent: string, depth: number) {
    for (const r of children.get(parent) ?? []) {
      if (visited.has(r.id)) continue;
      visited.add(r.id);
      out.push({ id: r.id, file: r.file, name: r.name, description: r.prompt, agentType: r.agentType, model: r.model, effort: r.effort,
        finished: r.archived, toolUseId: null, parent: parent === root ? null : parent, depth });
      add(r.id, depth + 1);
    }
  }
  add(root, 1);
  return out;
}
const defaultHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || join(homedir(), '.codex');
const indexes: Map<string, ReturnType<typeof codexSessionIndex>> = new Map();
function indexFor(home: string) {
  const key = resolve(home), index = indexes.get(key) ?? codexSessionIndex(key);
  indexes.delete(key); indexes.set(key, index);
  if (indexes.size > 4) indexes.delete((indexes.keys().next().value as string));
  return index;
}
export const findSession = (id: string, home: string = defaultHome()) => indexFor(home).find(id);
export const findCurrent = (options: CurrentOptions = {}) => indexFor(defaultHome(options.env)).findCurrent(options);
export const listSessions = (current: Current, home: string = defaultHome()) => indexFor(home).listSessions(current, true);
export const listAgents = (current: Current, home: string = defaultHome()) => indexFor(home).listAgents(current, true);
export const historySessions = (filter: HistoryFilter, home: string = defaultHome()) => indexFor(home).references(filter);
