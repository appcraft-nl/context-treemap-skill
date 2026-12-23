// History rankings use positive evidence from stored Codex activity. Inventory and activations can be incomplete.
import { readEntries } from '../../jsonl.ts';
import { toolGroup } from '../../util.ts';
import { historySessions } from './sessions.ts';
import { timelineItems } from './transcript.ts';
import { threadStartIndex } from './records.ts';
import type { History, SessionRef } from '../../types.d.ts';

const count = (counts: Map<string, number>, name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);

function skillPaths(text: unknown) {
  if (typeof text !== 'string') return [];
  return [...new Set([...text.matchAll(/(?:^|[\\/])([a-zA-Z0-9][a-zA-Z0-9._-]*)[\\/]SKILL\.md\b/g)].map((match) => match[1]))];
}

// An explicit read or shell reading command is evidence that a skill was consulted.
function skillReads(tool: string, input: Record<string, unknown> | undefined) {
  if (!input) return [];
  const toolName = toolGroup(tool)[1].split('.').at(-1) ?? '';
  if (/^(read|read_file|read_text_file|read_multiple_files)$/i.test(toolName)) {
    const paths = [input.path, input.file_path, input.file, ...(Array.isArray(input.paths) ? input.paths : [])];
    return [...new Set(paths.flatMap(skillPaths))];
  }
  let command = input.cmd ?? input.command;
  if (Array.isArray(command) && command.every((arg) => typeof arg === 'string')) {
    const executable = command[0]?.split(/[\\/]/).at(-1) ?? '';
    const shellFlag = ['sh', 'bash', 'zsh'].includes(executable) ? command.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg)) : -1;
    command = shellFlag >= 0 ? command[shellFlag + 1] : [executable, ...command.slice(1)].join(' ');
  }
  if (typeof command !== 'string') return [];
  const reads = [...command.matchAll(/(?:^|[;&|\n])\s*(?:cat|head|tail|less|more|bat|sed\s+-n)\b([^;&|\n]*)/g)];
  return [...new Set(reads.flatMap((m) => skillPaths(m[1])))];
}

export function scanHistory(scope: string, days: number, session: (SessionRef & { workspaceRoots?: string[] }) | null): History | null {
  if (scope === 'none') return null;
  const refs = historySessions({
    cwd: session?.cwd ?? process.cwd(), workspaceRoots: session?.workspaceRoots,
    scope: scope === 'all' ? 'all' : 'project', days,
  });
  const since = days ? Date.now() - days * 864e5 : 0;
  const history: History = { scope, days, sessions: 0, groups: new Set(), skillCalls: new Map(), commands: new Map(), groupCalls: new Map() };
  for (const ref of refs) {
    let entries;
    try { entries = readEntries(ref.file).entries; } catch { continue; }
    // Forked subagents may carry a copy of the parent's earlier rollout. Count only the child's own work.
    entries = entries.slice(threadStartIndex(entries, ref.startOrdinal));
    history.sessions++;
    // Visible lifecycle events and native calls can describe the same operation. The timeline resolves duplicate calls.
    for (const item of timelineItems(entries)) {
      if ((since && item.time && Date.parse(item.time) < since) || item.kind !== 'call' || !item.tool) continue;
      const [server] = toolGroup(item.tool);
      if (server !== 'built-in') {
        history.groups.add(server);
        if (history.groupCalls) count(history.groupCalls, server);
      }
      for (const name of skillReads(item.tool, item.input)) count(history.skillCalls, name);
    }
    const seen = new Set();
    for (const entry of entries) {
      if (since && entry.timestamp && Date.parse(entry.timestamp) < since) continue;
      if (entry.type !== 'event_msg' || entry.payload?.type !== 'item_completed') continue;
      const item = entry.payload.item;
      if (item?.type !== 'UserMessage') continue;
      if (item.id && seen.has(item.id)) continue;
      if (item.id) seen.add(item.id);
      for (const input of Array.isArray(item.content) ? item.content : []) {
        if (input?.type !== 'skill') continue;
        const name = typeof input.name === 'string' ? input.name : skillPaths(input.path)[0];
        if (name) count(history.skillCalls, name);
      }
    }
  }
  return history;
}
