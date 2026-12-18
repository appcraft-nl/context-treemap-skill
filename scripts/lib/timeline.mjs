// The transcript view (/transcript): every entry of a session, or of a subagent, as rows in the order they were written.
import { callSummary, contentItem, firstLine, resultText, section, summaryOf, withImages } from './content.mjs';
import { estTok, searchPattern } from './shared.mjs';
import { INTERNAL_ATTACHMENTS, typedText } from './transcript.mjs';
/** @import { AgentOf } from './content.mjs' */
/** @import { Attachment, Block, ContentItem, Entry, Live, TimelineRow } from './types.js' */

// What a row was made from: a content block of its entry, its attachment, or the entry itself (system, compact, raw).
/** @typedef {{ entry: Entry, block?: Block, attachment?: Attachment }} Source */

// The rows of `entries` and, by its index, each row in full. A user or assistant entry gives a row per content block
// (a tool result is its own row, where it arrived, with the row of the call it answers); an attachment, a system entry
// and a compaction one row each. What the view doesn't understand (Claude Code's own records, another conversation's
// entries) is a `raw` row, which the page hides unless asked. A row carries the content key of the tile that counts
// it, and the tokens it counted there; a row the split did not count (before the last compaction, or not in context)
// is sized ≈ chars/4 and has no key. `agentOf` names the subagent a call started.
/**
 * @param {Entry[]} entries
 * @param {Live} live
 * @param {AgentOf} [agentOf]
 * @returns {{ rows: TimelineRow[], full: (i: number) => ContentItem | null, search: (q: string) => number[] }}
 */
export function timeline(entries, live, agentOf = () => undefined) {
  const { byBlock, byEntry } = filedBy(live);
  /** @type {TimelineRow[]} */
  const rows = [];
  /** @type {Source[]} */
  const sources = [];
  /** @type {Map<string, number>} */
  const callRow = new Map(); // tool_use id -> its row
  entries.forEach((o, at) => {
    /**
     * @param {Omit<TimelineRow, 'i' | 'at' | 'tokens' | 'time'>} row
     * @param {Omit<Source, 'entry'>} from
     * @param {object} counted what the split filed it by (a block or attachment), if anything
     * @param {unknown} [sized] what to size it by when the split did not count it
     */
    const add = (row, from, counted, sized = counted) => {
      const f = byBlock.get(counted);
      rows.push({ i: rows.length, at, ...row, time: o.timestamp, tokens: Math.round(f ? f.tokens : sizeOf(sized)), ...(f && { key: f.key }) });
      sources.push({ entry: o, ...from });
    };
    if (o.type === 'attachment' && o.attachment && !INTERNAL_ATTACHMENTS.has(o.attachment.type) && !o.isSidechain)
      return add({ kind: 'attachment', summary: summaryOf({ attachment: o.attachment, w: 0 }) }, { attachment: o.attachment }, o.attachment);
    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') return add({ kind: 'compact', summary: 'Compacted: what came before is no longer in context' }, {}, o, '');
      const text = typeof o.content === 'string' ? o.content : '';
      return add({ kind: 'system', summary: [o.subtype, firstLine(text)].filter(Boolean).join(' · ') }, {}, o, text);
    }
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) return add({ kind: 'raw', summary: rawSummary(o) }, {}, o);
    const c = o.message?.content;
    if (typeof c === 'string') {
      const typed = o.type === 'user' ? typedText(o, c) : c;
      const kind = o.type === 'assistant' ? 'reply' : typed ? 'prompt' : 'system';
      return add({ kind, summary: firstLine(typed || c) }, {}, byEntry.get(at) ?? o, c);
    }
    for (const b of Array.isArray(c) ? c : []) {
      if (b.type === 'tool_use') {
        callRow.set(b.id, rows.length);
        const agent = agentOf(b.id);
        add({ kind: 'call', summary: b.name + ' · ' + callSummary(b.input ?? {}), tool: b.name, ...(agent && { agent }) }, { block: b }, b, b.input);
      } else if (b.type === 'tool_result') {
        const call = callRow.get(b.tool_use_id), tool = call != null ? rows[call].tool : undefined;
        add({ kind: 'result', summary: (tool ? tool + ' · ' : '') + firstLine(resultText(b.content)), ...(call != null && { answers: call }),
          ...(tool && { tool }), ...(b.is_error && { error: true }) }, { block: b }, b, b.content);
      } else if (b.type === 'thinking' || b.type === 'redacted_thinking' || o.type === 'assistant') {
        add({ kind: b.type.endsWith('thinking') ? 'thinking' : 'reply', summary: summaryOf({ block: b, w: 0 }) }, { block: b }, b);
      } else { // a user's text or image: what they typed, or what Claude Code added in their name
        const typed = b.type === 'text' ? typedText(o, String(b.text ?? '')) : o.isMeta ? '' : 'image';
        add({ kind: typed ? 'prompt' : 'system', summary: b.type === 'text' && typed ? firstLine(typed) : summaryOf({ block: b, w: 0 }) }, { block: b }, b);
      }
    }
  });
  const full = fullOf(rows, sources);
  return { rows, full, search: searchOf(rows, sources, full) };
}

// The first of the rows `before` that `after` has otherwise (its tile, size, link to an agent …), or their count when
// none.
/**
 * @param {TimelineRow[]} before
 * @param {TimelineRow[]} after
 * @returns {number}
 */
export function firstChanged(before, after) {
  const i = before.findIndex((r, i) => JSON.stringify(r) !== JSON.stringify(after[i]));
  return i < 0 ? before.length : i;
}

// The rows whose text holds `q`, case ignored, in order: the text the page shows of each, its summary and its sections
// in full (a call's arguments by name and value), images left out. Each row's text is put together once, when first
// searched, and kept by what the row was made from, which never changes once read: the next build of the rows (the
// transcript grew) has it too. The page highlights the same matches (see markText in helpers.js).
/** @type {WeakMap<object, string>} */
const searchTexts = new WeakMap();
/**
 * @param {TimelineRow[]} rows
 * @param {Source[]} sources
 * @param {(i: number) => ContentItem | null} full
 * @returns {(q: string) => number[]}
 */
function searchOf(rows, sources, full) {
  /** @param {number} i */
  const textOf = (i) => {
    const { entry, block, attachment } = sources[i], from = block ?? attachment ?? entry;
    let text = searchTexts.get(from);
    if (text === undefined) searchTexts.set(from, text = [rows[i].summary, ...(full(i)?.sections ?? []).flatMap((x) => x.input
      ? Object.entries(x.input).flatMap(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v, null, 2)]) : [x.text ?? ''])].join('\n'));
    return text;
  };
  return (q) => {
    if (!q) return [];
    const re = searchPattern(q);
    return rows.filter((r) => re.test(textOf(r.i))).map((r) => r.i);
  };
}

// An entry or block never changes once read: its size ≈ chars/4 is worked out once.
/** @type {WeakMap<object, number>} */
const sizes = new WeakMap();
/** @param {unknown} x */
function sizeOf(x) {
  if (typeof x !== 'object' || x === null) return estTok(typeof x === 'string' ? x : JSON.stringify(x ?? ''));
  let n = sizes.get(x);
  if (n === undefined) sizes.set(x, n = estTok(JSON.stringify(x)));
  return n;
}

// What the split filed, by the block or attachment it came from (and by entry index, for a message whose content is
// a string, which the split wraps in a block of its own): the content key of its tile and the tokens it counted there.
// An attachment whose listing the split shares out over several tiles is chipped with the first.
/** @param {Live} live */
function filedBy(live) {
  /** @type {Map<unknown, { key: string, tokens: number }>} */
  const byBlock = new Map();
  /** @type {Map<number, object>} */
  const byEntry = new Map();
  for (const [key, items] of live.items ?? []) {
    for (const x of items) {
      if ('input' in x) { // a call: its input and its result
        if (x.use) byBlock.set(x.use, { key, tokens: x.input });
        if (x.res) byBlock.set(x.res, { key, tokens: x.result });
        continue;
      }
      if ('text' in x) continue; // a text of the first request: not an entry
      const from = x.attachment ?? x.block;
      if (!from || byBlock.has(from)) continue;
      byBlock.set(from, { key, tokens: x.v ?? 0 });
      if ('at' in x && typeof x.at === 'number' && x.block) byEntry.set(x.at, x.block);
    }
  }
  return { byBlock, byEntry };
}
// A record of Claude Code's own, by its type and what names it.
/** @param {Entry} o */
const rawSummary = (o) => [o.isSidechain ? 'sidechain ' + (o.type ?? '') : o.type ?? 'entry', o.subtype, o.attachment?.type].filter(Boolean).join(' · ');

// Each row in full, in the format of /content's items, so the page draws both the same way. Only the rows and what
// they were made from are kept for it, not what the build worked with.
/**
 * @param {TimelineRow[]} rows
 * @param {Source[]} sources
 * @returns {(i: number) => ContentItem | null}
 */
const fullOf = (rows, sources) => (i) => {
  const row = rows[i], src = sources[i];
  if (!row) return null;
  const { entry, block, attachment } = src;
  const base = { time: row.time, summary: row.summary, ...(row.error && { error: /** @type {true} */ (true) }), ...(row.agent && { agent: row.agent }) };
  if (row.kind === 'call') return { ...base, sections: [{ label: 'Input', tokens: row.tokens, input: block?.input ?? {} }] };
  if (row.kind === 'result') { // with the file its call read or wrote, which says what language it is in
    const path = row.answers != null ? sources[row.answers].block?.input?.file_path : undefined;
    const s = withImages(section('Result', row.tokens, resultText(block?.content)), block?.content);
    return { ...base, sections: [{ ...s, ...(typeof path === 'string' && { path }) }] };
  }
  if (attachment || block) return { ...contentItem({ attachment, block, v: row.tokens, w: 0, time: row.time }), summary: row.summary };
  if (row.kind === 'raw') return { ...base, sections: [section('JSON', 0, JSON.stringify(entry, null, 2))] };
  const c = entry.message?.content ?? entry.content;
  return { ...base, sections: [section('Text', row.tokens, typeof c === 'string' ? c : JSON.stringify(c ?? entry, null, 2))] };
};
