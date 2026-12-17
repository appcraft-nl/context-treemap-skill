// The transcript view (/transcript): every entry of a session, or of a subagent, as rows in the order they were written.
import { attachmentView, blockView, callSummary, firstLine, resultText, section } from './content.mjs';
import { estTok } from './shared.mjs';
import { INTERNAL_ATTACHMENTS, commandOf } from './transcript.mjs';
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
 * @returns {{ rows: TimelineRow[], full: (i: number) => ContentItem | null }}
 */
export function timeline(entries, live, agentOf = () => undefined) {
  const filed = filedBy(live);
  /** @type {TimelineRow[]} */
  const rows = [];
  /** @type {Source[]} */
  const sources = [];
  /** @type {Map<string, number>} */
  const callRow = new Map(); // tool_use id -> its row
  let at = 0; // the entry the rows come from
  /**
   * @param {Omit<TimelineRow, 'i' | 'at' | 'tokens'>} row
   * @param {Source} src
   * @param {object} counted what the split filed it by (a block or attachment), if anything
   * @param {unknown} sized what to size it by when the split did not count it
   */
  const add = (row, src, counted, sized) => {
    const f = filed.get(counted);
    rows.push({ i: rows.length, at, ...row, tokens: Math.round(f ? f.tokens : estTok(typeof sized === 'string' ? sized : JSON.stringify(sized ?? ''))),
      ...(f && { key: f.key }) });
    sources.push(src);
  };
  entries.forEach((o, i) => {
    at = i;
    const time = o.timestamp;
    if (o.type === 'attachment' && o.attachment && !INTERNAL_ATTACHMENTS.has(o.attachment.type) && !o.isSidechain) {
      const a = o.attachment; // summed up as the content view does (summaryOf)
      return add({ kind: 'attachment', time, summary: (a.type ?? 'attachment') + ' · ' + firstLine(a.content ?? a.text ?? '') }, { entry: o, attachment: a }, a, a);
    }
    if (o.type === 'system') {
      const text = typeof o.content === 'string' ? o.content : '';
      if (o.subtype === 'compact_boundary') return add({ kind: 'compact', time, summary: 'Compacted: what came before is no longer in context' }, { entry: o }, o, '');
      return add({ kind: 'system', time, summary: [o.subtype, firstLine(text)].filter(Boolean).join(' · ') }, { entry: o }, o, text);
    }
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) return add({ kind: 'raw', time, summary: rawSummary(o) }, { entry: o }, o, o);
    const c = o.message?.content;
    if (typeof c === 'string') {
      const command = commandOf(c);
      const kind = o.type === 'assistant' ? 'reply' : o.isMeta || o.isCompactSummary || /^\s*<(local-command|system-reminder)/.test(c) ? 'system' : 'prompt';
      return add({ kind, time, summary: command ? ('/' + command.name + ' ' + command.args).trim() : firstLine(c) }, { entry: o }, filed.byEntry.get(at) ?? o, c);
    }
    for (const b of Array.isArray(c) ? c : []) {
      const src = { entry: o, block: b };
      if (b.type === 'tool_use') {
        callRow.set(b.id, rows.length);
        const agent = agentOf(b.id);
        add({ kind: 'call', time, summary: b.name + ' · ' + callSummary(b.input ?? {}), tool: b.name, ...(agent && { agent }) }, src, b, b.input);
      } else if (b.type === 'tool_result') {
        const call = callRow.get(b.tool_use_id), use = call != null ? rows[call] : null;
        add({ kind: 'result', time, summary: (use?.tool ? use.tool + ' · ' : '') + firstLine(resultText(b.content)), ...(call != null && { answers: call }),
          ...(use?.tool && { tool: use.tool }), ...(b.is_error && { error: true }) }, src, b, b.content);
      } else {
        const kind = b.type === 'thinking' || b.type === 'redacted_thinking' ? 'thinking' : o.type === 'assistant' ? 'reply' : o.isMeta ? 'system' : 'prompt';
        add({ kind, time, summary: firstLine(blockView(b)[1]) }, src, b, b);
      }
    }
  });
  return { rows, full: (i) => (rows[i] ? fullRow(rows[i], sources[i]) : null) };
}

// What the split filed, by the block or attachment it came from (and by entry index, for a message whose content is
// a string, which the split wraps in a block of its own): the content key of its tile and the tokens it counted there.
/**
 * @param {Live} live
 * @returns {Map<unknown, { key: string, tokens: number }> & { byEntry: Map<number, object> }}
 */
function filedBy(live) {
  /** @type {Map<unknown, { key: string, tokens: number }>} */
  const out = new Map();
  /** @type {Map<number, object>} */
  const byEntry = new Map();
  for (const [key, items] of live.items ?? []) {
    for (const x of items) {
      if ('input' in x) { // a call: its input and its result
        if (x.use) out.set(x.use, { key, tokens: x.input });
        if (x.res) out.set(x.res, { key, tokens: x.result });
        continue;
      }
      if ('text' in x) continue; // a text of the first request: not an entry
      const from = x.attachment ?? x.block;
      if (!from || out.has(from)) continue;
      out.set(from, { key, tokens: x.v ?? 0 });
      const at = /** @type {{ at?: number }} */ (x).at;
      if (at != null && x.block) byEntry.set(at, x.block);
    }
  }
  return Object.assign(out, { byEntry });
}
// A record of Claude Code's own, by its type and what names it.
/** @param {Entry} o */
const rawSummary = (o) => [o.isSidechain ? 'sidechain ' + (o.type ?? '') : o.type ?? 'entry', o.subtype, o.attachment?.type].filter(Boolean).join(' · ');

// A row in full, in the format of /content's items, so the page draws both the same way.
/**
 * @param {TimelineRow} row
 * @param {Source} src
 * @returns {ContentItem}
 */
function fullRow(row, { entry, block, attachment }) {
  const base = { time: row.time, summary: row.summary, ...(row.error && { error: /** @type {true} */ (true) }), ...(row.agent && { agent: row.agent }) };
  if (row.kind === 'raw') return { ...base, sections: [section('JSON', 0, JSON.stringify(entry, null, 2))] };
  if (row.kind === 'call' && block) return { ...base, sections: [{ label: 'Input', tokens: row.tokens, input: block.input ?? {} }] };
  if (row.kind === 'result' && block) return { ...base, sections: [section('Result', row.tokens, resultText(block.content))] };
  if (attachment) { const [label, text] = attachmentView(attachment); return { ...base, sections: [section(label, row.tokens, text)] }; }
  if (block) { const [label, text] = blockView(block); return { ...base, sections: [section(label, row.tokens, text)] }; }
  const c = entry.message?.content ?? entry.content;
  return { ...base, sections: [section('Text', row.tokens, typeof c === 'string' ? c : JSON.stringify(c ?? entry, null, 2))] };
}
