// Rollouts keep model-facing response items as well as the visible thread events. Project the first with
// stable source indices for context accounting, then fill presentation gaps using the second.
import { callSummary, firstLine } from '../../content.ts';
import { lineNumber } from '../../jsonl.ts';
import { estTok, searchPattern } from '../../shared.ts';
import type { ContentItem, ContentSection, Entry, TimelineRow } from '../../types.d.ts';
export type Payload = Record<string, any>;
export type NativeItem = { source: string, at: number, time?: string, kind: TimelineRow['kind'], role?: string, summary: string,
text: string, sections: ContentSection[], raw: Payload, tool?: string, callId?: string, input?: Record<string, unknown>,
error?: true, agent?: string, agents?: string[], nativeId?: string, summaryOfCompaction?: boolean };
const textValue = (x: unknown): string => typeof x === 'string' ? x : x == null ? '' : JSON.stringify(x, null, 2);
const string = (x: unknown): string|undefined => typeof x === 'string' && x.length ? x : undefined;
function inputOf(x: unknown): Record<string, unknown> {
  if (typeof x === 'string') {
    try { const parsed = JSON.parse(x); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed; } catch {}
    return { input: x };
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : { input: x ?? '' };
}
function contentOf(value: unknown): {text: string, images: string[]} {
  if (!Array.isArray(value)) return { text: textValue(value), images: [] };
  const texts: string[] = [], images: string[] = [];
  for (const part of value) {
    if (typeof part === 'string') { texts.push(part); continue; }
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') texts.push(part.text);
    else if (['image', 'input_image', 'local_image', 'Image', 'LocalImage'].includes(part.type)) {
      const image = string(part.image_url) ?? string(part.url);
      if (image?.startsWith('data:image/')) images.push(image);
      texts.push('[image' + (part.path ? ': ' + part.path : '') + ']');
    } else if (part.type === 'encrypted_content') texts.push('[opaque content]');
    else if (part.type === 'skill') texts.push('[skill: ' + (part.name ?? part.path ?? '') + ']');
    else texts.push(textValue(part));
  }
  return { text: texts.join('\n'), images };
}
function textSection(label: string, value: unknown): ContentSection {
  const { text, images } = contentOf(value);
  return { label, text, tokens: estTok(text), ...(images.length && { images }) };
}
export function toolName(p: Payload): string {
  const n = string(p.name) ?? string(p.tool) ?? p.type.replace(/_(call|output)$/, '');
  const ns = string(p.namespace);
  if (!ns || n.startsWith(ns + '.') || n.startsWith('mcp__')) return n;
  return ns.startsWith('mcp__') ? ns + '__' + n : ns + '.' + n;
}
const CONTEXT_TEXT = /^\s*(# AGENTS\.md\b|<environment_context>|<system-reminder>|<user_instructions>|<permissions\b|<skills(?:_instructions)?\b|<turn_aborted>|<subagent_notification>|<collaboration_mode>)/;
function userContent(p: Payload): unknown {
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (Array.isArray(kinds) && kinds.length && Array.isArray(p.content) && kinds.length === p.content.length) {
    return p.content.filter((_v: unknown, i: number) => typeof kinds[i] === 'string' && kinds[i].startsWith('user.'));
  }
  const { text } = contentOf(p.content);
  return CONTEXT_TEXT.test(text) ? '' : p.content;
}
export const userText = (p: Payload): string => contentOf(userContent(p)).text;

// Visible user input may include a skill selection or a local image path that the native model prompt renders
// separately. Compare the user's text and attachment kinds to find the native row; preserve visible mentions.
function promptIdentity(value: unknown) {
  if (!Array.isArray(value)) return contentOf(value).text.trim();
  const parts = value.filter((part) => !['skill', 'mention'].includes(part?.type))
    .map((part) => ['image', 'input_image', 'local_image', 'Image', 'LocalImage'].includes(part?.type) ? { type: 'image' } : part);
  return contentOf(parts).text.trim();
}
function native(raw: Payload, at: number, time: string|undefined, kind: NativeItem['kind'], sections: ContentSection[], extra: Partial<NativeItem> = {}): NativeItem {
  const text = sections.map((s) => s.text ?? textValue(s.input)).join('\n');
  return { source: String(at), at, time, kind, text, summary: firstLine(text) || kind, sections, raw, nativeId: string(raw.id), ...extra };
}
function call(p: Payload, at: number, time: string|undefined, tool: string, value: unknown, callId: string|undefined) {
  const input = inputOf(value);
  return native(p, at, time, 'call', [{ label: 'Input', input, tokens: estTok(JSON.stringify(input)) }],
    { tool, callId, input, summary: `${tool} · ${callSummary(input)}` });
}
function errorOf(p: Payload): true|undefined {
  return p.is_error === true || p.isError === true || p.success === false || ['failed', 'error', 'declined'].includes(p.status)
    || typeof p.exit_code === 'number' && p.exit_code !== 0 || p.result?.isError === true || p.output?.isError === true ? true : undefined;
}
function result(p: Payload, at: number, time: string|undefined, tool: string|undefined, output: unknown, callId: string|undefined) {
  return native(p, at, time, 'result', [textSection('Result', output)], { tool, callId, error: errorOf(p) });
}
// Project a model response item. Also used for compacted replacement history by context accounting.
export function responseItem(p: Payload, at: number, time?: string): NativeItem|null {
  if (!p || typeof p.type !== 'string') return null;
  switch (p.type) {
    case 'message': {
      const role = string(p.role) ?? 'unknown';
      const prompt = role === 'user' ? userText(p) : '';
      const kind = role === 'assistant' ? 'reply' : prompt ? 'prompt' : 'system';
      const section = textSection(kind === 'prompt' ? 'Prompt' : kind === 'reply' ? 'Reply' : `${role} message`, p.content);
      return native(p, at, time, kind, [section], { role, ...(kind === 'prompt' ? { summary: firstLine(prompt) } : kind === 'system' ? { summary: `${role} · ${firstLine(section.text)}` } : {}) });
    }
    case 'reasoning': {
      const summary = contentOf(p.summary).text, reasoning = contentOf(p.content).text;
      const text = [summary, reasoning, p.encrypted_content ? '[opaque reasoning]' : ''].filter(Boolean).join('\n') || '[opaque reasoning]';
      return native(p, at, time, 'thinking', [textSection('Reasoning', text)]);
    }
    case 'agent_message': return native(p, at, time, 'system', [textSection('Agent message', p.content)], { role: 'agent', summary: `Agent message · ${firstLine(contentOf(p.content).text)}` });
    case 'additional_tools': return native(p, at, time, 'system', [textSection('Additional tools', textValue(p.tools))], { role: p.role, summary: 'Additional tool definitions' });
    case 'configuration_update': return native(p, at, time, 'system', [textSection('Configuration update', p)], { summary: 'Configuration update' });
    case 'function_call': case 'custom_tool_call': case 'local_shell_call': case 'shell_call': case 'web_search_call': case 'image_generation_call': case 'computer_call':
      return call(p, at, time, toolName(p), p.arguments ?? p.input ?? p.action ?? p, string(p.call_id) ?? string(p.id));
    case 'function_call_output': case 'custom_tool_call_output': case 'local_shell_call_output': case 'shell_call_output': case 'computer_call_output': case 'web_search_result': case 'image_generation_result':
      return result(p, at, time, p.name ? toolName(p) : undefined, p.output ?? p.result ?? p, string(p.call_id) ?? string(p.id));
    default: return null;
  }
}
export function promptOf(record: Entry): string {
  const p = record?.payload;
  if (!p) return '';
  if (record.type === 'response_item' && p.type === 'message' && p.role === 'user') return userText(p);
  if (record.type === 'event_msg') {
    if (p.type === 'user_message') return string(p.message) ?? '';
    if (p.type === 'item_completed' && ['UserMessage', 'userMessage', 'user_message'].includes(p.item?.type)) return contentOf(p.item.content).text;
  }
  return '';
}
function visible(p: Payload, at: number, time?: string): NativeItem[] {
  if (p.type === 'user_message') return [native(p, at, time, 'prompt', [textSection('Prompt', p.message)], { role: 'user' })];
  if (p.type === 'agent_message') return [native(p, at, time, 'reply', [textSection('Reply', p.message)], { role: 'assistant' })];
  if (p.type === 'agent_reasoning') return [native(p, at, time, 'thinking', [textSection('Reasoning', p.text)])];
  if (p.type === 'exec_command_begin') return [call(p, at, time, 'shell', { command: p.command, cwd: p.cwd }, string(p.call_id))];
  if (p.type === 'exec_command_end') return [result(p, at, time, 'shell', p.aggregated_output ?? p.stdout ?? p.stderr, string(p.call_id))];
  if (p.type === 'mcp_tool_call_begin') return [call(p, at, time, `mcp__${p.invocation?.server}__${p.invocation?.tool}`, p.invocation?.arguments, string(p.call_id))];
  if (p.type === 'mcp_tool_call_end') return [result(p, at, time, `mcp__${p.invocation?.server}__${p.invocation?.tool}`, p.result ?? p.error, string(p.call_id))];
  if (p.type !== 'item_completed' || !p.item) return [];
  const i = p.item, id = string(i.id);
  if (['UserMessage', 'userMessage', 'user_message'].includes(i.type)) return [native(i, at, time, 'prompt', [textSection('Prompt', i.content)], { role: 'user' })];
  if (['AgentMessage', 'agentMessage', 'agent_message'].includes(i.type)) return [native(i, at, time, 'reply', [textSection('Reply', i.content ?? i.text)], { role: 'assistant' })];
  if (['Reasoning', 'reasoning'].includes(i.type)) return [native(i, at, time, 'thinking', [textSection('Reasoning', i.summary_text ?? i.summary ?? i.raw_content)])];
  let tool, value, output;
  let agents: string[] = [];
  switch (i.type) {
    case 'CommandExecution': case 'commandExecution': tool = 'shell'; value = { command: i.command, cwd: i.cwd }; output = i.aggregated_output ?? i.aggregatedOutput; break;
    case 'McpToolCall': case 'mcpToolCall': tool = `mcp__${i.server}__${i.tool}`; value = i.arguments; output = i.result ?? i.error; break;
    case 'FileChange': case 'fileChange': tool = 'apply_patch'; value = i.changes; output = [i.stdout, i.stderr].filter(Boolean).join('\n'); break;
    case 'Extension': tool = i.kind; value = i.action ?? i.query; output = i.results; break;
    case 'WebSearch': case 'webSearch': tool = 'web_search'; value = i.action ?? i.query; output = i.results; break;
    case 'ImageView': tool = 'image_view'; value = { path: i.path }; break;
    case 'CollabAgentToolCall': case 'collabAgentToolCall': tool = 'collaboration.' + i.tool; value = i.receiver_thread_ids ?? i.receiverThreadIds; output = i.agents_states ?? i.agentsStates; agents = ['spawn', 'spawn_agent'].includes(i.tool) ? (i.receiver_thread_ids ?? i.receiverThreadIds ?? []) : []; break;
    case 'SubAgentActivity': {
      tool = `collaboration.${i.kind}`; value = { agent: i.agent_thread_id, path: i.agent_path }; agents = i.kind === 'started' && i.agent_thread_id ? [i.agent_thread_id] : []; break;
    }
    case 'HookPrompt': return [native(i, at, time, 'system', [textSection('Hook prompt', i.fragments)], { summary: 'Hook prompt' })];
    default: return [];
  }
  const use = call(i, at, time, tool, value, id);
  if (agents.length) Object.assign(use, { agent: agents[0], agents });
  if (output == null) return [use];
  return [use, { ...result(i, at, time, tool, output, id), source: `${at}:result` }];
}
function rawItem(r: Entry, at: number) {
  const type = [r.type, r.payload?.type ?? r.payload?.item?.type].filter(Boolean).join(' · ');
  return native(r, at, r.timestamp, 'raw', [textSection('Raw record', r)], { summary: type || 'Record' });
}
const agentLink = (item: NativeItem, agent: string, index: number) => native(item.raw, item.at, item.time, 'system', [textSection('Subagent', agent)],
  { source: `${item.source}:agent:${index}`, agent, summary: `Subagent started · ${agent}` });
export function timelineItems(records: Entry[]): NativeItem[] {
  const byIndex: Map<number, NativeItem[]> = new Map();
  const byId: Map<string, NativeItem[]> = new Map();
  const byText: Map<string, NativeItem[]> = new Map();
  const calls: Map<string, NativeItem> = new Map();
  const events: {item: NativeItem, turn: number}[] = [];
  const seenEvents = new Set(), matched = new Set();
  const index = (map: Map<string, NativeItem[]>, key: string|undefined, item: NativeItem) => { if (!key) return; const group = map.get(key) ?? []; group.push(item); map.set(key, group); };
  const append = (item: NativeItem) => { const group = byIndex.get(item.at) ?? []; group.push(item); byIndex.set(item.at, group); };
  let turn = 0;
  for (const [at, r] of records.entries()) {
    const p = r?.payload ?? {};
    if (r?.type === 'event_msg' && ['task_started', 'turn_started'].includes(p.type)) turn++;
    if (r?.type === 'response_item') {
      const item = responseItem(p, at, r.timestamp);
      if (item) {
        byIndex.set(at, [item]);
        index(byId, item.nativeId && `${item.kind}:${item.nativeId}`, item);
        index(byId, item.callId && `${item.kind}:${item.callId}`, item);
        if (['prompt', 'reply', 'thinking'].includes(item.kind)) {
          const tx = item.kind === 'prompt' ? promptIdentity(userContent(p)) : item.text;
          if (tx) index(byText, `${turn}:${item.kind}:${tx}`, item);
        }
        if (item.kind === 'call' && item.callId) calls.set(item.callId, item);
        continue;
      }
    }
    if (r?.type === 'event_msg') {
      const items = visible(p, at, r.timestamp);
      if (items.length) { for (const item of items) events.push({ item, turn }); continue; }
    }
    if (r?.type === 'compacted') byIndex.set(at, [native(p, at, r.timestamp, 'compact', [textSection('Compaction', p.message || 'Context history compacted')])]);
    else if (r) byIndex.set(at, [rawItem(r, at)]);
  }
  for (const { item, turn: eventTurn } of events) {
    const id = item.callId ?? item.nativeId, eventKey = id && `${item.kind}:${id}:${item.raw.type}:${item.raw.kind ?? ''}:${item.agents?.join(',') ?? ''}`;
    if (eventKey && seenEvents.has(eventKey)) continue;
    if (eventKey) seenEvents.add(eventKey);
    let same: NativeItem|undefined;
    if (id) same = byId.get(`${item.kind}:${id}`)?.[0];
    const identity = item.kind === 'prompt' ? promptIdentity(item.raw.content ?? item.raw.message ?? item.text) : item.text;
    if (!same && identity && ['prompt', 'reply', 'thinking'].includes(item.kind)) {
      const matches = byText.get(`${eventTurn}:${item.kind}:${identity}`) ?? [];
      same = matches.filter((x) => !matched.has(x)).sort((a, b) => Math.abs(a.at - item.at) - Math.abs(b.at - item.at))[0];
    }
    // Legacy user events and model-facing user records can straddle the task-start boundary.
    if (!same && identity && item.kind === 'prompt') {
      const matches = [eventTurn - 1, eventTurn + 1].flatMap((t) => byText.get(`${t}:prompt:${identity}`) ?? []);
      same = matches.find((x) => !matched.has(x) && Math.abs(x.at - item.at) < 8);
    }
    // One visible completed tool event can carry both input and output. If its call id is known,
    // enrich the corresponding model-facing item, including errors and spawned children.
    if (item.kind === 'call' && id && calls.has(id)) same = calls.get(id);
    if (same) {
      matched.add(same);
      if (item.kind === 'prompt' && Array.isArray(item.raw.content)) {
        const mentions = item.raw.content.filter((part: Payload) => ['skill', 'mention'].includes(part?.type));
        if (mentions.length) {
          const section = textSection('Selected skills and mentions', mentions);
          if (section.text && !same.text.includes(section.text)) {
            same.text += '\n' + section.text;
            same.sections.push({ ...section, tokens: 0 });
          }
        }
      }
      if (item.error) same.error = true;
      if (item.agents?.length) {
        const previous = same.agents ?? [];
        same.agents = [...new Set([...previous, ...item.agents])]; same.agent = same.agents[0];
        // The shared timeline row can link one agent. Add a separate link for every additional child,
        // without assigning a second call id or counted allocation to the same spawn.
        item.agents.filter((agent) => agent !== same?.agent && !previous.includes(agent)).forEach((agent, n) => append(agentLink(item, agent, n)));
      }
      if (item.kind === 'call' && item.raw.result?.isError === true && id) {
        const res = byId.get(`result:${id}`)?.[0]; if (res) res.error = true;
      }
      continue;
    }
    append(item);
    item.agents?.slice(1).forEach((agent, n) => append(agentLink(item, agent, n)));
  }
  return [...byIndex].sort(([a], [b]) => a - b).flatMap(([, items]) => items);
}
export type Counted = { counted?: Map<string, {key: string, tokens: number}>, items?: ReadonlyMap<string, readonly { sources: (string | undefined)[] }[]> };
export function timeline(records: Entry[], live: Counted, startedBy: (callId: string) => string|undefined = () => undefined) {
  const items = timelineItems(records);
  const rows: TimelineRow[] = [];
  const calls: Map<string, number> = new Map();
  const rowOf = new Map<string, number>();
  for (const item of items) {
    const i = rows.length, counted = live.counted?.get(item.source), answers = item.kind === 'result' && item.callId ? calls.get(item.callId) : undefined;
    rowOf.set(item.source, i);
    if (item.kind === 'call' && item.callId) calls.set(item.callId, i);
    const tool = item.tool ?? (answers !== undefined ? rows[answers].tool : undefined);
    const agent = item.agent ?? (item.kind === 'call' && item.callId ? startedBy(item.callId) : undefined);
    rows.push({ i, at: item.at, line: lineNumber(records[item.at], item.at), kind: item.kind, time: item.time, summary: item.kind === 'result' && tool ? `${tool} · ${item.summary}` : item.summary,
      tokens: Math.round(counted?.tokens ?? item.sections.reduce((sum, section) => sum + section.tokens, 0)),
      ...(counted && { key: counted.key }), ...(tool && { tool }), ...(agent && { agent }), ...(item.error && { error: item.error }), ...(answers !== undefined && { answers }) });
  }
  const full = (i: number): ContentItem|null => {
    const row = rows[i], item = items[i];
    if (!row) return null;
    return { time: row.time, summary: row.summary, sections: item.sections.map((s, j) => ({ ...s, ...(j === 0 && { tokens: row.tokens }) })), ...(row.agent && { agent: row.agent }), ...(row.error && { error: row.error }) };
  };
  const search = (q: string) => {
    if (!q) return [];
    const pattern = searchPattern(q);
    return rows.filter((row) => pattern.test(row.summary + '\n' + items[row.i].text)).map((row) => row.i);
  };
  const contentSectionEntries = (key: string, index: number) => (live.items?.get(key)?.[index]?.sources ?? [])
    .map((source) => source === undefined ? undefined : rowOf.get(source));
  const contentEntries = (key: string, index: number) => [...new Set(contentSectionEntries(key, index).filter((i) => i != null))];
  return { rows, full, search, contentEntries, contentSectionEntries };
}
