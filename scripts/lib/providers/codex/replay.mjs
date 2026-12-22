import { responseItem, timelineItems, userText } from './transcript.mjs';
/** @import { Entry } from '../../types.js' */
/** @import { NativeItem, Payload } from './transcript.mjs' */
/** @typedef {NativeItem & { summaryOfCompaction?: boolean }} RetainedItem */

// Response IDs survive compaction. When an ID was not recorded, compare the actual payload; do not identify two
// unrelated identical messages as one item. The old source is reused at most once in a checkpoint.
/** @param {Payload} p */
const nativeKey = (p) => typeof p.id === 'string' && p.id ? `${p.type}:${p.id}` : null;
/** @param {Payload} p */
const rawText = (p) => typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map((/** @type {any} */ b) => b?.text ?? '').join('\n') : '';
/** @param {Payload} p */
const userBoundary = (p) => p?.type === 'message' && p.role === 'user' && !!userText(p);

/** @param {Entry[]} entries @param {number} through */
export function replay(entries, through) {
  const visible = timelineItems(entries.slice(0, through + 1));
  const projected = new Map(visible.filter((x) => x.kind !== 'raw' && entries[x.at]?.type === 'response_item').map((x) => [x.at, x]));
  /** @type {RetainedItem[]} */
  let active = [];
  /** @type {Map<string, RetainedItem>} */
  const known = new Map(), activeIds = new Map();
  let compacted = false, rolledBack = false, missingReplacement = false, unknown = false, resetAt = -1;
  /** @param {RetainedItem} x */
  function append(x) {
    const id = nativeKey(x.raw);
    if (id && activeIds.has(id)) {
      const previous = activeIds.get(id);
      if (previous && JSON.stringify(previous.raw) !== JSON.stringify(x.raw)) {
        active[active.indexOf(previous)] = x;
        activeIds.set(id, x);
        known.set(id, x);
      }
      return;
    }
    active.push(x);
    if (id) { known.set(id, x); activeIds.set(id, x); }
  }
  /** @param {RetainedItem[]} values */
  function replace(values) {
    active = [];
    activeIds.clear();
    for (const x of values) append(x);
  }
  for (let at = 0; at <= through && at < entries.length; at++) {
    const o = entries[at], p = o.payload ?? {};
    if (o.type === 'response_item') {
      const x = projected.get(at) ?? responseItem(p, at, o.timestamp);
      if (x) append(x); else unknown = true;
      continue;
    }
    if (o.type === 'compacted') {
      compacted = true;
      resetAt = at;
      const replacement = p.replacement_history;
      if (Array.isArray(replacement)) {
        /** @type {RetainedItem[]} */
        const retained = [];
        const used = new Set();
        for (const item of replacement) {
          const projected = responseItem(item, at, o.timestamp);
          if (!projected) { unknown = true; continue; }
          const id = nativeKey(item);
          let original = id ? known.get(id) : active.find((old) => !used.has(old) && JSON.stringify(item) === JSON.stringify(old.raw));
          if (original && used.has(original)) original = undefined;
          if (original) {
            used.add(original);
            // A rewritten item may share the same logical ID but has new model-visible content.
            if (projected.kind === original.kind && projected.role === original.role && projected.tool === original.tool && projected.text === original.text && item.encrypted_content === original.raw.encrypted_content && JSON.stringify(projected.sections) === JSON.stringify(original.sections)) {
              projected.source = original.source; projected.at = original.at; projected.time = original.time;
              projected.error = original.error; projected.agent = original.agent; projected.agents = original.agents;
            }
          }
          const text = rawText(item).trim();
          if (typeof p.message === 'string' && p.message.trim() && (text === p.message.trim() || text.startsWith('Another language model started') && text.endsWith(p.message.trim()))) projected.summaryOfCompaction = true;
          retained.push(projected);
        }
        replace(retained);
      } else {
        missingReplacement = true;
        // Legacy compaction retains user prompts and appends the summary. Other surviving context is unknown.
        replace(active.filter((x) => !x.summaryOfCompaction && userBoundary(x.raw)));
        if (typeof p.message === 'string' && p.message) {
          const projected = responseItem({ type: 'message', role: 'user', content: p.message }, at, o.timestamp);
          if (projected) append({ ...projected, summaryOfCompaction: true });
        }
      }
    }
    if (o.type === 'event_msg' && p.type === 'thread_rolled_back' && typeof p.num_turns === 'number' && p.num_turns > 0) {
      rolledBack = true;
      resetAt = at;
      let remaining = p.num_turns, first = -1;
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].summaryOfCompaction || !userBoundary(active[i].raw)) continue;
        first = i;
        if (--remaining <= 0) break;
      }
      if (first >= 0) replace(active.slice(0, first));
    }
  }
  // Old event-only rollouts can have displayable prompt/reply pairs without any model-facing response items. The
  // event projection is a partial estimate and won't be mixed with native items (potential duplicate model input).
  const legacyFallback = active.length === 0 && !compacted && !rolledBack;
  if (legacyFallback) active = visible.filter((x) => x.kind === 'prompt' || x.kind === 'reply' || x.kind === 'thinking');
  const meta = entries.slice(0, through + 1).find((o) => o.type === 'session_meta')?.payload;
  return { active, base: typeof meta?.base_instructions === 'string' ? meta.base_instructions : meta?.base_instructions?.text, compacted, rolledBack, resetAt, missingReplacement, legacyFallback: legacyFallback && active.length > 0, unknown };
}
