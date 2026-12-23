// What the script and the browser page share: page() (page.ts) writes every export of this file ahead of the page's
// scripts, as its source, so the page sizes and labels things the way the script does. Keep it free of imports (types
// aside) and of anything a browser lacks. Node strips type syntax before page() serializes the functions.
// Tokens are estimated as ≈ chars/4 for text and ~1.5k per image wherever the API's own counts aren't available.
import type { Row } from './types.d.ts';
// c: a string, a content block or an array of them
export const estTok = (c: any): number => {
  if (c == null) return 0;
  if (typeof c === 'string') return Math.ceil(c.length / 4);
  if (Array.isArray(c)) return c.reduce((s, b) => s + estTok(b), 0);
  if (c.type === 'text') return estTok(c.text);
  if (c.type === 'image') return 1500;
  if (c.type === 'tool_reference') return 0;
  return Math.ceil(JSON.stringify(c).length / 4);
};
export const fmt = (n: number): string => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n)));
export const serverLabel = (name: string): string => name.replace(/^claude_ai_/, 'claude.ai › ');
// A sidebar row's size and hover text, as the page and the summary show them, from its flags: `estimatedTools`, the number
// of tools sized from their definitions because /context did not list them; `unsized`, the number of tools of unknown
// size, not in `value`; `ifLoaded`, a deferred size (what loading every tool would cost). `tools` is a server row's
// tool count. The page gets these functions as they are.
export const rowSize = (r: Omit<Row, 'name'>): string => (r.unsized && r.unsized === r.tools ? 'unknown'
  : (r.estimatedTools ? '≈' : r.unsized ? '≥' : '') + fmt(r.value) + (r.ifLoaded ? ' if loaded' : ''));
export const rowTools = (r: Row, n: number): string => (!r.tools ? 'this tool' : n === r.tools ? 'this server' : n + ' of its tools');
export const rowTitle = (r: Row): string => (r.title || r.name)
  + (r.estimatedTools ? ': estimated, because /context did not list ' + rowTools(r, r.estimatedTools) : '')
  + (!r.unsized ? '' : r.unsized === r.tools ? ': size unknown, because /context did not list this server'
    : ': /context gave no size for ' + rowTools(r, r.unsized));
// A search as a pattern that finds it anywhere, case ignored: the script's search (timeline.ts) and the page's marks.
export const searchPattern = (q: string, flags: string = 'i'): RegExp => new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
