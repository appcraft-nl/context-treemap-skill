// Presentation of the recorded Codex context, using the same page contracts as Claude Code.
import { isAbsolute } from 'node:path';
import { skillInfo } from '../../skills.ts';
import { fmt } from '../../shared.ts';
import { byValue, sumLeaves } from '../../util.ts';
import type { CodexLive } from './context.ts';
import type { Data, Picker, Row, Section, TreeNode, ViewInputs } from '../../types.d.ts';

function usage(live: CodexLive | null, full: boolean = false) {
  if (live?.total == null) return 'Context unavailable';
  const size = (live.accuracy === 'estimated' ? '≈' : '') + fmt(live.total);
  if (!live.window) return size + (full ? ' tokens · window unknown' : ' tokens');
  const percent = ' (' + Math.round(100 * live.total / live.window) + '%)';
  return size + (full ? ' / ' + fmt(live.window) : '') + percent;
}

function pickerOf(live: CodexLive | null, inputs: ViewInputs<CodexLive>): Picker {
  const meta = inputs.sessions && inputs.tx.entries?.find((e) => e.type === 'session_meta');
  return inputs.picker ?? {
    main: { model: live?.model ?? null, effort: live?.effort ?? null, usage: usage(live),
      ...(inputs.sessions && { time: meta?.payload?.timestamp ?? meta?.timestamp ?? null }) },
    agents: inputs.agents.map(({ agent, live: child }) => ({
      id: agent.id, name: agent.name, description: agent.description, finished: agent.finished,
      parent: agent.parent, depth: agent.depth, model: child.model ?? agent.model,
      effort: child.effort ?? agent.effort, usage: usage(child),
    })),
    sessions: inputs.sessions ?? [],
  };
}

const nodeRow = (node: TreeNode) => ({ name: node.name, value: sumLeaves([node]), ref: node.ref });
const toolRow = (node: TreeNode) => ({ ...nodeRow(node), name: node.full ?? node.name });

// A leaf's allocated value is the one the treemap actually counts.
function leavesOf(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => node.children ? leavesOf(node.children) : [node]);
}

function sidebarOf(live: CodexLive | null, nodes: Data['nodes'], inputs: ViewInputs<CodexLive>): Section[] {
  const sections: Section[] = [];
  const add = (title: string, hue: number, rows: Row[], note?: string, flags?: Partial<Section>) => {
    if (rows.length) sections.push({ title, hue, rows, note, ...flags });
  };
  const used = nodes.filter((n) => !n.empty && !n.deferred && n.value > 0);
  const free = nodes.filter((n) => n.empty && n.value > 0);
  add('Categories', 210, used.map(nodeRow).sort(byValue), 'The allocation across recorded context is estimated.', { copyOfNodes: true });
  add('Not in context', 210, free.map(nodeRow), 'Room left in the reported context window.', { copyOfNodes: true, off: true });
  const messages = used.find((n) => n.name === 'Messages');
  add('Messages', 330, (messages?.children ?? []).map(nodeRow).sort(byValue), 'Estimated sizes of the retained conversation.');
  add('Subagents', 280, inputs.agents.map(({ agent, live: child, total }) => ({
    name: (agent.depth > 1 ? '\u00a0\u00a0'.repeat(agent.depth - 2) + '↳ ' : '') +
      (agent.finished ? '✓ ' : '● ') + [agent.name, agent.effort, agent.description].filter(Boolean).join(' · '),
    value: total, agent: agent.id, title: agent.name + ' · ' + usage(child, true),
  })), 'Each child thread has its own context window.');

  if (live) {
    const definitions = used.find((n) => n.name === 'Tool definitions');
    const tools = leavesOf(definitions?.children ?? []).filter((n) => n.ref?.startsWith('tool:'));
    const servers = (definitions?.children ?? []).filter((n) => n.ref?.startsWith('server:'))
      .map((n) => ({ ...nodeRow(n), tools: leavesOf(n.children ?? []).filter((child) => child.ref?.startsWith('tool:')).length }));
    add('Recorded tool definitions by namespace', 190, servers.sort(byValue),
      'Estimated cost of declarations recorded for this thread.');
    add('Heaviest recorded tool definitions', 190, tools.map(toolRow).sort(byValue).slice(0, 20));
    const calls = leavesOf(messages?.children ?? []).filter((n) => n.calls);
    add('Heaviest tool calls', 330, calls.map(toolRow).sort(byValue).slice(0, 20), 'Combined estimated inputs and results retained in context.');
    const skills = used.find((n) => n.name === 'Skills');
    const skillRows = leavesOf(skills?.children ?? []).filter((n) => n.ref?.startsWith('skill:')).map(nodeRow);
    add('Heaviest skills', 55, skillRows.sort(byValue).slice(0, 12));
  }
  const history = inputs.history;
  if (history) {
    add('Observed MCP calls by server', 12, [...(history.groupCalls ?? [])].map(([name, value]) => ({ name, value, ref: 'server:' + name })).sort(byValue),
      'Recorded tool calls in the scanned threads. The values are occurrence counts.');
    add('Observed skill uses', 55, [...history.skillCalls].map(([name, value]) => ({ name, value, ref: 'skill:' + name })).sort(byValue),
      'Recorded mentions and reads in the scanned threads. The values are occurrence counts.');
    sections.push({ title: 'History coverage', rows: [], note: 'Scanned ' + history.sessions + ' threads ' +
      (history.scope === 'all' ? 'across projects' : 'in this project') + (history.days ? ' over the last ' + history.days + ' days' : '') +
      '. Some activations and available tools may be absent from stored records.' });
  }
  if (live?.notes.length) sections.push({ title: 'Context coverage', note: live.notes.join(' '), rows: [] });
  return sections;
}

export function buildData(live: CodexLive | null, inputs: ViewInputs<CodexLive>): { data: Data, warnings: string[], restart: boolean } {
  const picker = pickerOf(live, inputs);
  const nodes: Data['nodes'] = [...(live?.nodes ?? [])];
  if (live?.total != null && live.window && live.window > live.total)
    nodes.push({ name: 'Free space', value: live.window - live.total, empty: true });
  const headline = live?.accuracy === 'reported' ? 'reported context' : live?.accuracy === 'estimated' ? 'estimated context' : 'context unavailable';
  const asOf = headline + (live?.time ? ', as of ' + new Date(live.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
  const header = ['Codex', 'Estimated breakdown'];
  const details = new Map(live?.details);
  for (const [key, detail] of details) {
    if (detail.kind === 'skill' && detail.dir && isAbsolute(detail.dir))
      details.set(key, { ...detail, ...skillInfo({ dir: detail.dir, source: detail.source ?? 'Recorded listing' }) });
  }
  const data: Data = {
    header, headerNotes: {
      Codex: 'Context and transcript information recorded by the local Codex thread.',
      'Estimated breakdown': 'Recorded material is attributed to categories using estimates. The headline describes the latest applicable context snapshot.',
    },
    provider: 'codex', windowSize: live?.window ?? null,
    usage: usage(live, true), asOf, main: picker.main,
    viewNote: inputs.agent ? 'A child thread with its own context window.' : inputs.earlier ? 'Another thread, read from its local history.' : '',
    nodes, sidebar: sidebarOf(live, nodes, inputs), details: Object.fromEntries(details),
    editor: inputs.editor, agents: picker.agents, sessions: picker.sessions,
    session: inputs.earlier ?? null, agent: inputs.agent?.agent.id ?? null, project: inputs.project,
  };
  return { data, warnings: [], restart: false };
}
