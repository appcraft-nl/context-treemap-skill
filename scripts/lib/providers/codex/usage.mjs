import { threadStartIndex } from './records.mjs';
/** @import { Entry } from '../../types.js' */
/** @typedef {{ input: number, output: number, cached: number, reasoning: number, total: number }} TokenUsage */
/** @typedef {{ at: number, time?: string, usage: TokenUsage, accuracy: 'reported' | 'estimated', window: number|null, model:string|null, effort:string|null, includesReasoning?:boolean }} UsageSnapshot */

/** @param {unknown} n */
const token = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
/** @param {unknown} n */
const windowSize = (n) => token(n) || null;
/** @param {unknown} value @returns {TokenUsage|null} */
export function readUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const u = /** @type {Record<string, unknown>} */ (value);
  const input = token(u.input_tokens), output = token(u.output_tokens);
  const total = token(u.total_tokens) ?? (input !== null && output !== null ? input + output : null);
  if (total === null || !Number.isSafeInteger(total)) return null;
  return { input: input ?? 0, output: output ?? 0, cached: Math.min(input ?? 0, token(u.cached_input_tokens) ?? 0), reasoning: Math.min(output ?? 0, token(u.reasoning_output_tokens) ?? 0), total };
}
/** @param {TokenUsage | null} a @param {TokenUsage | null} b */
const sameUsage = (a, b) => a !== null && b !== null && a.input === b.input && a.output === b.output && a.cached === b.cached && a.reasoning === b.reasoning && a.total === b.total;
/** @param {any} p */
const auxiliary = (p) => Boolean(p?.guardian || p?.auxiliary || p?.spending_only || p?.context === 'spending_only');
/** @param {any} p */
export const isOutput = (p) => p?.type === 'reasoning' || p?.type === 'message' && p.role === 'assistant' || p?.type === 'function_call' || p?.type === 'custom_tool_call' || p?.type === 'web_search_call' || p?.type === 'image_generation_call' || p?.type === 'local_shell_call' || p?.type === 'computer_call' || p?.type === 'tool_search_call';

// A response's usage record precedes its tool outputs and the corresponding token_count event in current rollouts.
// A token_count can also be emitted for rate-limit updates or restored state; it need not represent another query.
/** @param {Entry[]} entries */
export function selectUsage(entries) {
  const meta = entries.find((o) => o.type === 'session_meta')?.payload;
  const start = token(meta?.subagent_history_start_ordinal);
  const childStart = start ? threadStartIndex(entries, start) : null;
  /** @type {Set<string>} */
  const auxiliaryIds = new Set();
  for (const o of entries) {
    const p = o.payload;
    if (o.type === 'compacted' && typeof p?.compaction_response_id === 'string') auxiliaryIds.add(p.compaction_response_id);
    if (!auxiliary(p)) continue;
    if (typeof p.response_id === 'string') auxiliaryIds.add(p.response_id);
  }
  /** @type {UsageSnapshot[]} */
  const snapshots = [];
  /** @type {UsageSnapshot|null} */
  let latest = null;
  /** @type {TokenUsage|null} */
  let cumulative = null;
  /** @type {TokenUsage|null} */
  let restored = null;
  /** @type {{ at:number, usage:TokenUsage }|null} */
  let lastAuxiliary = null;
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string|null} */
  let model = null;
  /** @type {string|null} */
  let effort = null;
  /** @type {number|null} */
  let window = null;
  /** @type {string|null} */
  let windowId = typeof meta?.context_window?.window_id === 'string' ? meta.context_window.window_id : null;
  let lastOutput = -1, reset = -1;
  let taskWindowPending = false;
  /** @param {number} at @param {number} observedAt @param {TokenUsage} usage @param {UsageSnapshot['accuracy']} accuracy */
  function save(at, observedAt, usage, accuracy) {
    /** @type {UsageSnapshot} */
    const s = { at, time: entries[observedAt]?.timestamp, usage, accuracy, window, model, effort };
    snapshots.push(s);
    taskWindowPending = false;
    return s;
  }
  function startChild() {
    // Earlier copied records describe the parent's retained context. They are useful for historical attribution,
    // but the child needs its own context measurement, settings, and spending counters.
    restored = latest?.usage ?? restored;
    latest = null;
    cumulative = null;
    lastAuxiliary = null;
    model = typeof meta?.model === 'string' ? meta.model : null;
    effort = null;
    window = null;
    windowId = typeof meta?.context_window?.window_id === 'string' ? meta.context_window.window_id : null;
    taskWindowPending = false;
    reset = (childStart ?? 0) - 1;
    lastOutput = -1;
  }
  entries.forEach((o, at) => {
    const p = o.payload ?? {};
    const e = o.type === 'event_msg' ? p.type : null;
    if (at === childStart) startChild();
    const settings = o.type === 'turn_context' || o.type === 'session_meta' && p === meta ? p : e === 'thread_settings_applied' ? p.thread_settings : null;
    if (settings) {
      if (typeof settings.model === 'string' && model !== settings.model) {
        if (model && !(o.type === 'turn_context' && taskWindowPending)) window = null;
        model = settings.model;
      }
      if (typeof (settings.effort ?? settings.reasoning_effort) === 'string') effort = settings.effort ?? settings.reasoning_effort;
      window = windowSize(settings.model_context_window) ?? window;
    }
    if (e === 'task_started' || e === 'turn_started') {
      const taskWindow = windowSize(p.model_context_window);
      if (taskWindow) { window = taskWindow; taskWindowPending = true; }
    }
    if (o.type === 'response_item') {
      if (p.type === 'configuration_update' && typeof p.reasoning?.effort === 'string') effort = p.reasoning.effort;
      if (isOutput(p)) lastOutput = at;
    }
    if (o.type === 'compacted' || e === 'thread_rolled_back') {
      restored = readUsage(p.latest_token_usage_record?.usage) ?? latest?.usage ?? null;
      latest = null;
      reset = at;
      lastOutput = -1;
      lastAuxiliary = null;
      if (typeof p.window_id === 'string') windowId = p.window_id;
    }
    const recordedWindow = p.window_id ?? p.context_window_id ?? p.info?.window_id;
    const stale = typeof recordedWindow === 'string' && windowId !== null && recordedWindow !== windowId;
    if (!stale && (auxiliary(p) || auxiliaryIds.has(p.response_id))) {
      const u = readUsage(p.token_usage ?? p.usage);
      if (u) lastAuxiliary = { at, usage:u };
    }
    if (o.type === 'token_usage_record') {
      if (childStart !== null && at >= childStart && typeof p.thread_id === 'string' && typeof meta?.id === 'string' && p.thread_id !== meta.id) return;
      const total = readUsage(p.thread_token_usage);
      if (total && (!cumulative || total.total >= cumulative.total)) cumulative = total;
      const u = readUsage(p.usage);
      if (!u || stale || auxiliary(p) || auxiliaryIds.has(p.response_id) || p.response_id && seen.has(p.response_id)) return;
      if (p.response_id) seen.add(p.response_id);
      if (typeof p.model === 'string') { if (model && model !== p.model) window = windowSize(p.model_context_window); model = p.model; }
      window = windowSize(p.model_context_window) ?? window;
      latest = save(at, at, u, 'reported');
      restored = null;
      return;
    }
    if (e !== 'token_count') return;
    if (childStart !== null && at >= childStart && typeof p.thread_id === 'string' && typeof meta?.id === 'string' && p.thread_id !== meta.id) return;
    const u = readUsage(p.info?.last_token_usage), total = readUsage(p.info?.total_token_usage), previousTotal = cumulative;
    // Codex sets input/output to zero when it replaces measured usage with a local retained-history estimate.
    const localEstimate = u !== null && u.total > 0 && p.info?.last_token_usage?.input_tokens === 0 && p.info?.last_token_usage?.output_tokens === 0;
    // Fork/rollback records may restore a parent's or the old window's measurement. Wait for fresh response evidence.
    if (!localEstimate && sameUsage(restored, u)) {
      const advanced = u && lastOutput > reset && total && previousTotal && total.total - previousTotal.total === u.total;
      if (!advanced) return;
    }
    if (total && (!cumulative || total.total >= cumulative.total)) cumulative = total;
    if (!u || stale || auxiliary(p) || auxiliaryIds.has(p.response_id)) return;
    // Older token_count records have no response ID. A preceding auxiliary completion may account for the
    // identical usage, but only when no model output or applicable measurement followed that completion.
    if (lastAuxiliary && lastAuxiliary.at > Math.max(lastOutput, latest?.at ?? reset) && sameUsage(lastAuxiliary.usage, u)) return;
    window = windowSize(p.info?.model_context_window) ?? window;
    if (latest && sameUsage(latest.usage, u)) {
      // A genuine legacy response may coincidentally have the same size, but needs new output and spending evidence.
      const advanced = lastOutput > latest.at && total && previousTotal && total.total - previousTotal.total === u.total;
      if (!advanced) {
        if (latest.model === model) latest.window = window ?? latest.window;
        if (typeof p.info.last_usage_includes_reasoning === 'boolean') latest.includesReasoning = p.info.last_usage_includes_reasoning;
        return;
      }
    }
    const boundary = !localEstimate && lastOutput > (latest?.at ?? reset) ? lastOutput : at;
    latest = save(boundary, at, u, localEstimate ? 'estimated' : 'reported');
    if (typeof p.info.last_usage_includes_reasoning === 'boolean') latest.includesReasoning = p.info.last_usage_includes_reasoning;
    restored = null;
  });
  if (childStart !== null && childStart >= entries.length) startChild();
  return { snapshot: /** @type {UsageSnapshot|null} */ (latest), snapshots, cumulative: /** @type {TokenUsage|null} */ (cumulative), model: /** @type {string|null} */ (model), effort: /** @type {string|null} */ (effort), window: /** @type {number|null} */ (window) };
}
