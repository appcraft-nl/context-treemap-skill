// Shared summary and section formatting for transcript/content views.
import { basename, dirname } from 'node:path';
/** @import { ContentSection } from './types.js' */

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
