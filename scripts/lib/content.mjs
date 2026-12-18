// What a tile holds, for the live page's content view (/content).
import { basename, dirname } from 'node:path';
import { LATE_ATTACHMENTS } from './messages.mjs';
import { fmt } from './shared.mjs';
/** @import { Attachment, Block, ContentItem, ContentRow, ContentSection, Item, Live } from './types.js' */

// ---------- what a tile holds (--serve) ----------
// The items behind a tile whose node has a `content` key, as the split filed them: "start:<category>" (each text the
// first request and later listings sent), "bucket:<Messages bucket>" (each message, thinking block or attachment) or
// "calls:<tool>" (each call, with its input and result); [] for a key with nothing behind it. Each is sized by the
// tokens the split counted for it.
/**
 * @param {Live} live
 * @param {string} key
 * @returns {Item[]}
 */
export const tileItems = (live, key) => live.items?.get(key) ?? [];
// The list the content view shows: one light row per item, without rendering its text. `agentOf` names the subagent
// a call started (by the call's id), which the page offers to open.
/** @typedef {(callId: string | undefined) => string | undefined} AgentOf */
/**
 * @param {Item[]} items
 * @param {AgentOf} [agentOf]
 * @returns {ContentRow[]}
 */
export const contentList = (items, agentOf = () => undefined) => items.map((x, i) => {
  const agent = 'input' in x ? agentOf(x.use?.id) : undefined;
  return { i, time: x.time, summary: summaryOf(x), tokens: tokensOf(x), ...(isError(x) && { error: true }), ...(agent && { agent }) };
});
// A call (Item) has an input; a start text (StartItem) its text; any other item is a SplitItem.
/**
 * @param {Item} x
 * @returns {boolean}
 */
const isError = (x) => 'input' in x && !!x.res?.is_error;
/**
 * @param {Item} x
 * @returns {number}
 */
const tokensOf = (x) => ('input' in x ? Math.round(x.input) + (x.res ? Math.round(x.result) : 0) : Math.round(x.v ?? 0));
/**
 * @param {Item} x
 * @returns {string}
 */
export function summaryOf(x) {
  if ('input' in x) return callSummary(x.use?.input ?? {});
  if ('text' in x) return x.text?.name ?? firstLine(startText(x.text)); // a tool schema by its name
  if (x.attachment) return (x.attachment.type ?? 'attachment') + ' · ' + firstLine(x.attachment.content ?? x.attachment.text ?? '');
  return x.block ? firstLine(blockView(x.block)[1]) : '';
}
// One item in full: { time, summary, error?, sections: [{ label, tokens, text, cut? } or { label, tokens, input }] }.
// A text past MAX_CHARS is cut, as a page can't show megabytes in one block anyway.
const MAX_CHARS = 400000;
/**
 * @param {string} label
 * @param {number | undefined} v
 * @param {string} text
 * @returns {ContentSection}
 */
export const section = (label, v, text) => ({ label, tokens: Math.round(v ?? 0),
  ...(text.length > MAX_CHARS ? { text: text.slice(0, MAX_CHARS), cut: text.length - MAX_CHARS } : { text }) });
/**
 * @param {Item} x
 * @param {AgentOf} [agentOf]
 * @returns {ContentItem}
 */
export function contentItem(x, agentOf = () => undefined) {
  /** @type {ContentSection[]} */
  let sections;
  if ('input' in x) {
    sections = [{ label: 'Input', tokens: Math.round(x.input), input: x.use?.input ?? {} }];
    if (x.res) sections.push(withImages(section('Result', x.result, resultText(x.res.content)), x.res.content));
  } else {
    const [label, text] = 'text' in x ? ['Text', startText(x.text)] : x.attachment ? attachmentView(x.attachment) : blockView(x.block ?? { type: 'text' });
    sections = [withImages(section(label, x.v, text), 'block' in x && x.block ? [x.block] : [])];
  }
  const agent = 'input' in x ? agentOf(x.use?.id) : undefined;
  return { time: x.time, summary: summaryOf(x), sections, ...(isError(x) && { error: true }), ...(agent && { agent }) };
}
// A section with the images among its blocks, as data URLs the page shows (an image is sent whole, never cut).
/**
 * @param {ContentSection} s
 * @param {any} blocks
 * @returns {ContentSection}
 */
export function withImages(s, blocks) {
  const images = Array.isArray(blocks) ? blocks.map(imageUrl).filter((u) => u != null) : [];
  return images.length ? { ...s, images } : s;
}
/**
 * @param {Block} b
 * @returns {string | undefined}
 */
const imageUrl = (b) => (b?.type !== 'image' ? undefined
  : b.source?.type === 'base64' && /^image\/[\w.+-]+$/.test(b.source.media_type ?? '') && typeof b.source.data === 'string'
    ? 'data:' + b.source.media_type + ';base64,' + b.source.data
    : b.source?.type === 'url' && /^https?:/.test(b.source.url ?? '') ? b.source.url : undefined);
/**
 * @param {Attachment} a
 * @returns {[string, string]}
 */
const attachmentView = (a) => [a.type ?? 'attachment', LATE_ATTACHMENTS[a.type]?.text(a) ?? JSON.stringify(a, null, 2)];
/**
 * @param {Block} b
 * @returns {[string, string]}
 */
function blockView(b) {
  switch (b.type) {
    case 'text': return ['Text', b.text ?? ''];
    case 'image': return ['image', '[image' + (b.source?.media_type ? ', ' + b.source.media_type : '')
      + (b.source?.data ? ', ' + fmt(b.source.data.length * 3 / 4 / 1024) + ' KB' : '') + ']'];
    case 'thinking': return ['thinking', b.thinking ?? ''];
    case 'redacted_thinking': return ['redacted_thinking', '[redacted thinking]'];
    default: return [b.type, JSON.stringify(b, null, 2)];
  }
}
// A start text: the system prompt's blocks joined, a tool schema laid out as JSON.
/**
 * @param {any} t
 * @returns {string}
 */
const startText = (t) => (Array.isArray(t) ? t.map((b) => b.text ?? JSON.stringify(b)).join('\n\n')
  : typeof t === 'string' ? t : JSON.stringify(t, null, 2));
// A tool result's content as text: its text blocks, with a placeholder for anything else.
/**
 * @param {any} c
 * @returns {string}
 */
export const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text
  : b.type === 'tool_reference' ? '[loaded tool ' + b.tool_name + ']' : '[' + b.type + ']')).join('\n') : JSON.stringify(c ?? ''));
/** @param {string} t */
export const clipLine = (t, n = 160) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
// ANSI escape codes, left out of a summary line (the page's copy, HL_ESC in highlight.js, keeps their colours).
const ANSI = /\x1b(?:\[[0-9;?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
// The first line of a text worth showing, without ANSI codes; a JSON object (a tool schema) by its name.
/**
 * @param {any} value
 * @returns {string}
 */
export function firstLine(value) {
  const text = (typeof value === 'string' ? value : JSON.stringify(value ?? '')).replace(ANSI, '');
  if (/^\s*\{/.test(text)) try { const o = JSON.parse(text); if (typeof o.name === 'string') return o.name; } catch {}
  return clipLine(text.split('\n').map((l) => l.trim()).find((l) => l && !/^[{[]$/.test(l)) ?? '');
}
// One line that tells a call from the others of its tool: its file (with the lines read), command, pattern or query,
// else its first short string argument.
/**
 * @param {Record<string, any>} input
 * @returns {string}
 */
export function callSummary(input) {
  const file = input.file_path ?? input.notebook_path;
  if (typeof file === 'string') {
    const from = input.offset ?? 1, lines = input.limit ? ' ' + from + '–' + (from + input.limit - 1) : input.offset ? ' from ' + from : '';
    return clipLine(basename(file) + lines + ' · ' + dirname(file));
  }
  for (const k of ['command', 'pattern', 'query', 'url', 'skill', 'description', 'prompt', 'action'])
    if (typeof input[k] === 'string') return clipLine(firstLine(input[k]) + (k === 'pattern' && input.path ? ' · ' + input.path : ''));
  const str = Object.values(input).find((v) => typeof v === 'string');
  return clipLine(str != null ? firstLine(str) : JSON.stringify(input));
}
