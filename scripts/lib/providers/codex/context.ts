// Context occupancy is the last applicable response's usage, with a replay of retained history at its boundary.
// Local estimates only allocate that budget among recorded text, schemas and tool activity. A positive remainder
// stays visible because a rollout alone does not establish that the complete model request was reproduced.
import { replay } from './replay.ts';
import { selectUsage } from './usage.ts';
import { contributions } from './contributions.ts';
import { getOrInsert } from '../../util.ts';
import type { AgentOf, CategoryNode, ContentItem, ContentRow, Detail, Entry, TreeNode } from '../../types.d.ts';
import type { Piece } from './contributions.ts';
import type { TokenUsage, UsageSnapshot } from './usage.ts';
export type CodexContentItem = ContentItem & { callId?:string, sources:(string | undefined)[] };
export type CodexLive = { provider:'codex', total: number|null, window:number|null, time?:string, accuracy:'reported'|'estimated'|'unavailable', notes:string[], model:string|null, effort:string|null,
nodes:CategoryNode[], details:Map<string,Detail>, items:Map<string,CodexContentItem[]>, counted:Map<string,{key:string,tokens:number}>, cumulative?:TokenUsage };

// Cumulative rounding preserves the budget exactly. Use equal shares only when there is measured output but none
// of its available pieces has an estimable weight, for example an opaque reasoning placeholder.
function shares(weights: number[], total: number): number[] {
  const sum = weights.reduce((n, w) => n + w, 0), divisor = sum || weights.length;
  let soFar = 0, assigned = 0;
  return weights.map((w) => {
    soFar += sum ? w : 1;
    const next = Math.round(total * soFar / divisor), result = next - assigned;
    assigned = next;
    return result;
  });
}
function weightTo(ps: Piece[], total: number, measured: boolean) {
  const weights = shares(ps.map((p) => p.weight), total);
  ps.forEach((p, i) => { p.weight = weights[i]; p.measured = measured; });
}

// Usage records report totals for each response. They can size its reasoning and distribute visible output over
// that response's calls/replies. Older outputs are estimates of what survived in serialized model history.
function sizeOutputs(pieces: Piece[], snapshots: UsageSnapshot[], latest: UsageSnapshot|null, resetAt: number) {
  const outputs = pieces.filter((p) => p.output).sort((a,b) => a.at - b.at);
  let cursor = 0;
  for (const s of snapshots) {
    const response: Piece[] = [];
    while (cursor < outputs.length && outputs[cursor].at <= s.at) {
      const p = outputs[cursor++];
      // Replacement items created at compaction are input to later responses. Earlier retained items with original
      // source IDs can still use their original response usage as an estimate.
      if (s.at > resetAt && p.at <= resetAt) continue;
      response.push(p);
    }
    if (s.accuracy !== 'reported') continue;
    const actual = s === latest;
    const reasoning = response.filter((p) => p.output === 'reasoning');
    const visible = response.filter((p) => p.output === 'visible');
    if (!s.reasoningReported && reasoning.length) {
      const estimated = Math.min(s.usage.output, reasoning.reduce((n, p) => n + p.weight, 0));
      weightTo(reasoning, estimated, false);
      if (visible.length) weightTo(visible, s.usage.output - estimated, false);
      continue;
    }
    if (reasoning.length) weightTo(reasoning, s.usage.reasoning, actual);
    else if (actual && s.usage.reasoning) pieces.push({ at: s.at, category:'Messages', name:'Reasoning', summary:'Reported reasoning (opaque)', time:s.time,
      weight:s.usage.reasoning, measured:true, sections:[{ label:'Reasoning', text:'[Reported reasoning without a recorded item]', tokens:s.usage.reasoning }] });
    if (visible.length) weightTo(visible, s.usage.output - s.usage.reasoning, actual);
  }
}
function fit(pieces: Piece[], snapshot: UsageSnapshot|null) {
  if (!snapshot) { for (const p of pieces) p.value = p.weight; return { residual: 0, constrained:false }; }
  const budget = snapshot.usage.total;
  const measured = pieces.filter((p) => p.measured), estimates = pieces.filter((p) => !p.measured);
  const measureSum = measured.reduce((n, p) => n + p.weight, 0), estSum = estimates.reduce((n, p) => n + p.weight, 0);
  const measuredValue = Math.min(budget, measureSum);
  const reserved = snapshot.accuracy === 'reported' ? Math.min(budget, Math.max(measuredValue, snapshot.usage.output)) : measuredValue;
  const estimatedValue = Math.min(budget - reserved, estSum);
  const measuredShares = shares(measured.map((p) => p.weight), measuredValue);
  const estimatedShares = shares(estimates.map((p) => p.weight), estimatedValue);
  measured.forEach((p, i) => { p.value = measuredShares[i]; });
  estimates.forEach((p, i) => { p.value = estimatedShares[i]; });
  return { residual: budget - measuredValue - estimatedValue, constrained: measuredValue < measureSum || estimatedValue < estSum };
}
const valueOf = (p: Piece) => p.value ?? 0;
const totalOf = (pieces: Piece[]) => pieces.reduce((n,p) => n + valueOf(p), 0);

function itemOf(p: Piece): CodexContentItem {
  const values = shares(p.sections.map((s) => s.tokens), valueOf(p));
  return { time:p.time, summary:p.summary, sections:p.sections.map((s,i) => ({ ...s, tokens:values[i] })), error:p.error, agent:p.agent, callId:p.callId, sources:p.sections.map(() => p.source) };
}
function itemsOf(ps: Piece[]): CodexContentItem[] {
  const items: CodexContentItem[] = [];
  const calls: Map<string,CodexContentItem> = new Map();
  for (const p of ps) {
    const item = itemOf(p);
    if (!p.phase || !p.callId) { items.push(item); continue; }
    const key = `${p.full}:${p.callId}`, original = calls.get(key);
    if (!original) { calls.set(key, item); items.push(item); continue; }
    if (p.phase === 'call') {
      original.sections.unshift(...item.sections);
      original.sources.unshift(...item.sources);
    } else {
      original.sections.push(...item.sections);
      original.sources.push(...item.sources);
    }
    if (item.error) original.error = true;
    if (item.agent) original.agent = item.agent;
  }
  return items;
}

function file(pieces: Piece[], details: Map<string,Detail>, residual: number) {
  const items: Map<string,CodexContentItem[]> = new Map();
  const counted: Map<string,{key:string,tokens:number}> = new Map();
  const sourceKeys: Map<string,Map<string,{category:string,tokens:number}>> = new Map();
  const categories: Map<string,Piece[]> = new Map();
  function recordItems(key: string, ps: Piece[]) { items.set(key, itemsOf(ps)); }
  function link(key: string, ps: Piece[]) {
    for (const p of ps) {
      if (!p.source) continue;
      const keys = getOrInsert(sourceKeys, p.source, () => new Map());
      const allocation = getOrInsert(keys, key, () => ({ category:p.category, tokens:0 }));
      allocation.tokens += valueOf(p);
    }
  }
  function leaves(ps: Piece[], parent: string): TreeNode[] {
    const groups: Map<string,Piece[]> = new Map();
    for (const p of ps) getOrInsert(groups, p.full ?? p.ref ?? p.name, () => []).push(p);
    return [...groups].map(([id, parts]) => {
      const p = parts[0], key = `${parent}:${id}`, value = totalOf(parts);
      recordItems(key, parts);
      link(key, parts);
      const ref = p.ref ?? (p.full && details.has('tool:' + p.full) ? 'tool:' + p.full : undefined);
      const base = { name:p.name, value, content:key, estimated:true, ...(p.full && { full:p.full }), ...(ref && { ref }) };
      if (!p.phase) {
        const detail = ref ? details.get(ref) : undefined;
        if (detail?.kind === 'skill' || detail?.kind === 'tool' && !detail.deferred) detail.tokens = (detail.tokens ?? 0) + value;
        return base;
      }
      const input = totalOf(parts.filter((x) => x.phase === 'call')), result = totalOf(parts.filter((x) => x.phase === 'result'));
      const callItems = items.get(key) ?? [];
      const calls = new Set(parts.filter((x) => x.phase === 'call').map((x) => x.callId)).size;
      return { ...base, calls, input, result, max:callItems.reduce((highest,x) => Math.max(highest,x.sections.reduce((n,s) => n+s.tokens,0)),0) };
    });
  }
  function groups(ps: Piece[], parent: string): TreeNode[] {
    const namespaces: Map<string,Piece[]> = new Map();
    for (const p of ps) getOrInsert(namespaces, p.group ?? 'built-in', () => []).push(p);
    return [...namespaces].map(([name, parts]) => {
      const key = `${parent}:${name}`, ref = 'server:' + name;
      recordItems(key, parts);
      return { name, value:totalOf(parts), content:key, children:leaves(parts,key), ...(details.has(ref) && { ref }) };
    });
  }
  for (const p of pieces) getOrInsert(categories, p.category, () => []).push(p);
  const nodes: CategoryNode[] = [];
  for (const [name, ps] of categories) {
    const key = 'category:' + name;
    recordItems(key, ps);
    let children: TreeNode[];
    if (name === 'Messages') {
      children = leaves(ps.filter((p) => !p.phase), key);
      const calls = ps.filter((p) => !!p.phase);
      if (calls.length) {
        const content = 'calls';
        recordItems(content, calls);
        children.push({ name:'Tool calls', value:totalOf(calls), content, children:groups(calls, content) });
      }
    } else if (name === 'Tool definitions') children = groups(ps, key);
    else children = leaves(ps, key);
    nodes.push({ name, value:totalOf(ps), content:key, estimated:true, children });
  }
  for (const [source, keys] of sourceKeys) {
    // A single message or additional_tools item can contribute to several leaves. Link to their common category,
    // or to the category receiving its largest share if the source contains different kinds of context.
    const categories: Map<string,{key:string,tokens:number,leaves:number}> = new Map();
    for (const [key, a] of keys) {
      const c = getOrInsert(categories, a.category, () => ({ key,tokens:0,leaves:0 }));
      c.tokens += a.tokens;
      c.leaves++;
      if (c.leaves > 1) c.key = 'category:' + a.category;
    }
    const allocations = [...categories.values()].sort((a,b) => b.tokens - a.tokens);
    counted.set(source, { key:allocations[0].key,tokens:allocations.reduce((n,a) => n + a.tokens,0) });
  }
  if (residual) nodes.push({ name:'Unattributed context', value:residual, note:'Reported context not explained by available recorded content.', estimated:true });
  return { nodes, items, counted, details };
}

export function analyze(entries: Entry[], _options: {agent?:boolean} = {}): CodexLive {
  const { snapshot, snapshots, model, effort, window, cumulative, modelsAt } = selectUsage(entries);
  const through = snapshot?.at ?? entries.length - 1;
  const retained = replay(entries, through);
  const { pieces, details } = contributions(retained.active, retained.base, modelsAt);
  sizeOutputs(pieces, snapshots, snapshot, retained.resetAt);
  const { residual, constrained } = fit(pieces, snapshot);
  const total = snapshot?.usage.total ?? (pieces.length ? totalOf(pieces) : null);
  const accuracy = snapshot?.accuracy ?? (total === null ? 'unavailable' : 'estimated');
  const measuredWindow = snapshot ? snapshot.window : window;
  const notes = ['Breakdown estimates use recorded model-facing text, tool declarations and response usage. Other prompt material and exact tokenization may be unavailable.'];
  if (accuracy === 'reported') notes.push('Headline uses the last reported context usage. Cached input and reasoning output are included in the input and output totals. Cumulative usage is spending across responses.');
  if (snapshot?.accuracy === 'estimated') notes.push('The rollout reported a local context estimate after a history change.');
  if (!snapshot && total !== null) notes.push('No applicable context usage snapshot was available. Headline estimates recorded material only.');
  if (total === null) notes.push('No measurable model-facing content or context usage was recorded.');
  if (!measuredWindow) notes.push('The model context window was not recorded.');
  else notes.push('Percentage uses raw occupancy of the recorded model window. Codex may display remaining context with a baseline allowance.');
  if (snapshot && entries.slice(through + 1).some((o) => o.type === 'response_item')) notes.push('New model-facing items after the measured response are pending and appear in transcript history.');
  if (snapshot && (snapshot.model !== model || snapshot.effort !== effort)) notes.push('Thread settings changed after the measured response. Its model and effort are shown with the applicable usage.');
  if (snapshot?.includesReasoning === false) notes.push('The usage snapshot excluded some retained reasoning; displayed occupancy follows the recorded total.');
  if (retained.compacted) notes.push('Context uses the retained history after the last compaction. Earlier transcript rows remain available.');
  if (retained.rolledBack) notes.push('Rolled-back user turns were removed from the context estimate.');
  if (retained.missingReplacement) notes.push('A legacy compaction omitted replacement history, so only recorded user prompts and its summary could be replayed.');
  if (retained.legacyFallback) notes.push('This rollout contains visible events without model-facing items. Those events contribute a partial estimate.');
  if (retained.unknown) notes.push('Some response item types could not be classified.');
  if (entries.find((o) => o.type === 'session_meta')?.payload?.subagent_history_start_ordinal > 0) notes.push('The child thread includes inherited recorded history. Context measurement and cumulative usage describe its own work after the recorded start.');
  if (constrained) notes.push('Estimated contributions were proportionally reduced to fit the recorded context.');
  if (residual) notes.push('Unattributed context represents the portion of the headline that recorded estimates do not explain.');
  return { provider:'codex', total, accuracy, window:measuredWindow, time:snapshot?.time ?? entries[through]?.timestamp,
    model:snapshot ? snapshot.model : model, effort:snapshot ? snapshot.effort : effort, notes, ...file(pieces, details, residual), ...(cumulative && { cumulative }) };
}

export function content(live: CodexLive, key: string, index: number|null, startedBy: AgentOf = () => undefined): ContentRow[]|ContentItem|null {
  const list = live.items.get(key) ?? [];
  if (index === null) return list.map((x,i) => ({ i, time:x.time, summary:x.summary, tokens:x.sections.reduce((n,s) => n + s.tokens, 0), error:x.error, agent:x.agent ?? startedBy(x.callId) }));
  const item = list[index];
  if (!item) return null;
  const { callId, sources: _, ...result } = item;
  return { ...result, agent:result.agent ?? startedBy(callId) };
}
