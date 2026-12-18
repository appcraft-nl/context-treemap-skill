// What the script and the browser page share: page() (page.mjs) writes every export of this file ahead of the page's
// scripts, as its source, so the page sizes and labels things the way the script does. Keep it free of imports (types
// aside) and of anything a browser lacks; JSDoc goes above a declaration, never inline in its parameters.
// Tokens are estimated as ≈ chars/4 for text and ~1.5k per image wherever the API's own counts aren't available.
/** @import { Row } from './types.js' */
/**
 * @param {any} c a string, a content block or an array of them
 * @returns {number}
 */
export const estTok = (c) => {
  if (c == null) return 0;
  if (typeof c === 'string') return Math.ceil(c.length / 4);
  if (Array.isArray(c)) return c.reduce((s, b) => s + estTok(b), 0);
  if (c.type === 'text') return estTok(c.text);
  if (c.type === 'image') return 1500;
  if (c.type === 'tool_reference') return 0;
  return Math.ceil(JSON.stringify(c).length / 4);
};
/**
 * @param {number} n
 * @returns {string}
 */
export const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n)));
/**
 * @param {string} name
 * @returns {string}
 */
export const serverLabel = (name) => name.replace(/^claude_ai_/, 'claude.ai › ');
// A sidebar row's size and hover text, as the page and the summary show them, from its flags: `estimatedTools`, the number
// of tools sized from their definitions because /context did not list them; `unsized`, the number of tools of unknown
// size, not in `value`; `ifLoaded`, a deferred size (what loading every tool would cost). `tools` is a server row's
// tool count. The page gets these functions as they are.
/**
 * @param {Omit<Row, 'name'>} r
 * @returns {string}
 */
export const rowSize = (r) => (r.unsized && r.unsized === r.tools ? 'unknown'
  : (r.estimatedTools ? '≈' : r.unsized ? '≥' : '') + fmt(r.value) + (r.ifLoaded ? ' if loaded' : ''));
/**
 * @param {Row} r
 * @param {number} n
 * @returns {string}
 */
export const rowTools = (r, n) => (!r.tools ? 'this tool' : n === r.tools ? 'this server' : n + ' of its tools');
/**
 * @param {Row} r
 * @returns {string}
 */
export const rowTitle = (r) => (r.title || r.name)
  + (r.estimatedTools ? ': estimated, because /context did not list ' + rowTools(r, r.estimatedTools) : '')
  + (!r.unsized ? '' : r.unsized === r.tools ? ': size unknown, because /context did not list this server'
    : ': /context gave no size for ' + rowTools(r, r.unsized));
// A search as a pattern that finds it anywhere, case ignored: the script's search (timeline.mjs) and the page's marks.
/**
 * @param {string} q
 * @param {string} [flags]
 * @returns {RegExp}
 */
export const searchPattern = (q, flags = 'i') => new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
