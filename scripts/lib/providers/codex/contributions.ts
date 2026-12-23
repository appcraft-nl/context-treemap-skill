import { dirname } from 'node:path';
import { estTok } from '../../shared.ts';
import { firstLine, section } from '../../content.ts';
import { toolGroup } from '../../util.ts';
import { responseItem, toolName } from './transcript.ts';
import type { ContentSection, Detail, JsonSchema } from '../../types.d.ts';
import type { NativeItem, Payload } from './transcript.ts';
import type { RetainedItem } from './replay.ts';
export type Piece = { source?: string, at: number, time?:string, category: string, name: string, summary: string, weight: number, sections:ContentSection[], value?:number, ref?:string, full?:string, group?:string, callId?:string, phase?:'call'|'result', error?:true, agent?:string, output?:'reasoning'|'visible', measured?:boolean };

export function definitionGroup(full: string): [string,string] {
  const [group, name] = toolGroup(full);
  if (group !== 'built-in' || !full.includes('.')) return [group, name];
  const at = full.indexOf('.');
  return [full.slice(0, at), full.slice(at + 1)];
}
const piece = (x: NativeItem|null, category: string, name: string, sections: ContentSection[], extra: Partial<Piece> = {}): Piece => ({ source: x?.source, at: x?.at ?? -1, time: x?.time, category, name, summary: x?.summary ?? name,
  sections, weight: sections.reduce((n, s) => n + s.tokens, 0), ...extra });
const textPiece = (x: NativeItem|null, category: string, name: string, text: string, extra?: Partial<Piece>) => piece(x, category, name, [section(category, estTok(text), text)], extra);

function categoryOf(kind: string|undefined, text: string, role: string|undefined) {
  if (kind === 'model.base_instructions' || role === 'system') return 'System prompt';
  if (kind?.startsWith('agents_md.') || kind?.startsWith('memory.') || /^\s*(# (AGENTS\.md|AGENTS\.override\.md)\b|<user_instructions>)/.test(text)) return 'Project instructions';
  if (kind?.startsWith('host_skills.') || kind?.startsWith('skills.') || /^\s*<skills_instructions>/.test(text)) return 'Skills';
  if (kind === 'tools.deferred_namespaces' || /^\s*<tools>/.test(text)) return 'Deferred tool names';
  if (role === 'assistant' || role === 'user' && (kind?.startsWith('user.') || !kind && !/^\s*<(environment_context|system-reminder|turn_aborted|subagent_notification|collaboration_mode|permissions\b)/.test(text))) return 'Messages';
  return 'Environment & session';
}

function skillPieces(x: NativeItem, text: string, details: Map<string, Detail>): Piece[] {
  const pieces: Piece[] = [];
  let other: string[] = [];
  let available = false;
  const flush = () => { if (other.length) { pieces.push(textPiece(x, 'Skills', 'Listing instructions', other.join('\n'))); other = []; } };
  for (const line of text.split('\n')) {
    if (/^\s*#{2,}\s+Available skills\b/i.test(line)) available = true;
    else if (/^\s*#{2,}/.test(line)) available = false;
    const match = line.match(/^\s*-\s+([^:]+):\s*(.*)$/);
    const file = line.match(/\(file:\s*([^)]*SKILL\.md)\)/)?.[1];
    if (!match || !available && !file) { other.push(line); continue; }
    flush();
    const name = match[1].trim(), ref = 'skill:' + name;
    const listing = file ? match[2].replace(/\s*\(file:\s*[^)]*\)\s*$/, '').trim() : match[2];
    if (!details.has(ref)) details.set(ref, { kind: 'skill', name, listing, ...(file && { dir: dirname(file), from: dirname(file), source: 'Recorded listing' }), tokens: 0 });
    pieces.push(textPiece(x, 'Skills', name, line, { ref, summary: name }));
  }
  flush();
  return pieces;
}

function deferredPieces(x: NativeItem, text: string, details: Map<string, Detail>): Piece[] {
  const pieces: Piece[] = [];
  const other: string[] = [];
  let deferred = false;
  for (const line of text.split('\n')) {
    if (/^\s*Deferred tool namespaces\s*:/i.test(line)) deferred = true;
    const match = deferred && line.match(/^\s*-\s+([\w.-]+):\s*(.*)$/);
    if (!match) { other.push(line); continue; }
    const name = match[1], group = name.startsWith('mcp__') ? name.slice(5) : name, ref = 'server:' + group;
    // This is a namespace announcement. Only additional_tools can establish which schemas were declared.
    if (!details.has(ref)) details.set(ref, { kind:'server', name:group, id:group, tools:[] });
    pieces.push(textPiece(x, 'Deferred tool names', name, line, { ref, summary:name }));
  }
  if (other.length) pieces.unshift(textPiece(x, 'Deferred tool names', 'Listing instructions', other.join('\n')));
  return pieces;
}

function toolPieces(x: NativeItem, details: Map<string, Detail>): Piece[] {
  const pieces: Piece[] = [];
  function tool(t: Payload, ns: string|undefined) {
    if (typeof t.name !== 'string' || !t.name) return;
    const full = toolName({ ...t, namespace: ns ?? t.namespace }), [group, name] = definitionGroup(full), ref = 'tool:' + full;
    const text = JSON.stringify(t, null, 2);
    pieces.push(piece(x, 'Tool definitions', name, [section('Definition', estTok(JSON.stringify(t)), text)], { group, full, ref, summary: full }));
    const schema = t.parameters ?? t.input_schema;
    details.set(ref, { kind:'tool', name: full, server: group, description: typeof t.description === 'string' ? t.description : undefined, ...(schema && typeof schema === 'object' && { schema: (schema as JsonSchema) }), tokens: 0 });
    if (group !== 'built-in') {
      const sref = 'server:' + group;
      if (!details.has(sref)) details.set(sref, { kind: 'server', name: group, id: group, tools: [] });
      const s = details.get(sref);
      if (s?.kind === 'server' && !s.tools.includes(full)) s.tools.push(full);
    }
  }
  for (const t of Array.isArray(x.raw.tools) ? x.raw.tools : []) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'namespace' && Array.isArray(t.tools) && typeof t.name === 'string') {
      const { tools, ...wrapper } = t;
      const group = t.name.startsWith('mcp__') ? t.name.slice(5) : t.name;
      pieces.push(piece(x, 'Tool definitions', 'Namespace declaration', [section('Namespace', estTok(JSON.stringify(wrapper)), JSON.stringify(wrapper, null, 2))], { group, summary: t.name }));
      for (const child of tools) if (child && typeof child === 'object') tool(child, t.name);
    } else tool(t, undefined);
  }
  return pieces;
}

function messagePieces(x: NativeItem, details: Map<string, Detail>): Piece[] {
  if (x.raw.type !== 'message') return [piece(x, 'Messages', x.kind === 'prompt' ? 'User prompts' : 'Assistant replies', x.sections, { output: x.kind === 'reply' ? 'visible' : undefined })];
  const p = x.raw, blocks = Array.isArray(p.content) ? p.content : [p.content];
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const pieces: Piece[] = [];
  blocks.forEach((b: any, i: number) => {
    const projected = responseItem({ ...p, content: [b] }, x.at, x.time);
    if (!projected) return;
    const text = typeof b === 'string' ? b : b?.text ?? projected.text;
    const kind = Array.isArray(kinds) && kinds.length === blocks.length && typeof kinds[i] === 'string' && kinds[i] !== 'unknown' ? kinds[i] : undefined;
    const category = categoryOf(kind, text, x.role);
    if (category === 'Skills') { pieces.push(...skillPieces(x, text, details)); return; }
    if (category === 'Deferred tool names') { pieces.push(...deferredPieces(x, text, details)); return; }
    const isImage = ['input_image', 'image', 'local_image'].includes(b?.type);
    const name = category === 'Messages' ? x.role === 'assistant' ? 'Assistant replies' : 'User prompts' : category;
    const sections = projected.sections.map((s) => ({ ...s, tokens: isImage ? 1500 : estTok(s.text ?? text) }));
    pieces.push(piece(x, category, name, sections, { summary: firstLine(text) || x.summary, output: x.role === 'assistant' ? 'visible' : undefined }));
  });
  return pieces;
}

// Calibrated against single-reasoning-item responses in local rollouts. Ciphertext has
// substantial fixed overhead, so its full encoded length is a poor token estimate.
// These coefficients are specific to the observed model/serialization format.
function reasoningWeight(x: RetainedItem, model: string|null|undefined) {
  const length = typeof x.raw.encrypted_content === 'string' ? x.raw.encrypted_content.length : 0;
  if (length && model === 'gpt-6.2-sol') return Math.max(1, Math.round(length * 715 / 10_000 - 285.5));
  if (length && model === 'codex-auto-review') return Math.max(1, Math.round(length * 804 / 10_000 - 271.1));
  return estTok(x.text.replace(/\[opaque reasoning\]/g, '').trim()) || 1;
}

export function contributions(active: RetainedItem[], base: unknown, modelsAt: ReadonlyMap<number, string|null>) {
  const details: Map<string, Detail> = new Map();
  const pieces: Piece[] = [];
  const callTools: Map<string, string> = new Map();
  for (const x of active) if (x.kind === 'call' && x.callId && x.tool) callTools.set(x.callId, x.tool);
  for (const x of active) {
    if (x.summaryOfCompaction) { pieces.push(piece(x, 'Compaction summary', 'Summary', x.sections)); continue; }
    if (x.raw.type === 'additional_tools') { pieces.push(...toolPieces(x, details)); continue; }
    if (x.raw.type === 'configuration_update') continue; // Recorded settings are metadata, not necessarily prompt text.
    if (x.raw.type === 'message' || x.kind === 'reply' || x.kind === 'prompt') { pieces.push(...messagePieces(x, details)); continue; }
    if (x.kind === 'thinking') {
      const weight = reasoningWeight(x, modelsAt.get(x.at));
      pieces.push(piece(x, 'Messages', 'Reasoning', x.sections, { weight, output:'reasoning' }));
      continue;
    }
    if (x.kind === 'call' || x.kind === 'result') {
      const full = x.tool ?? (x.callId ? callTools.get(x.callId) : undefined) ?? 'Unmatched tool result';
      const [group, name] = definitionGroup(full);
      const rawInput = x.raw.arguments ?? x.raw.input;
      const output = x.raw.output ?? x.raw.result;
      const images = Array.isArray(output) ? output.filter((b) => ['input_image', 'image', 'local_image'].includes(b?.type)).length : 0;
      const weight = x.kind === 'call' && rawInput != null ? estTok(typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput)) : x.sections.reduce((n,s) => n + s.tokens, 0) + images * 1500;
      pieces.push(piece(x, 'Messages', name, x.sections, { full, group, weight, callId: x.callId ?? x.source, phase: x.kind,
        output: x.kind === 'call' ? 'visible' : undefined, agent: x.agent, error: x.error }));
      continue;
    }
    if (x.kind === 'system') pieces.push(piece(x, 'Environment & session', x.raw.type === 'agent_message' ? 'Agent messages' : 'Instructions', x.sections));
  }
  // New rollouts often repeat exactly the same base instructions as a developer-role response item.
  if (typeof base === 'string' && base && !pieces.some((p) => p.category === 'System prompt' || p.sections.some((s) => s.text === base)))
    pieces.unshift(textPiece(null, 'System prompt', 'Base instructions', base));
  return { pieces, details };
}
