import { rowSize, rowTitle } from './shared.mjs';
/** @import { CategoryNode, Data } from './types.js' */
// The page model as short Markdown, printed after the path so Claude can report the numbers without reading the page.
// The categories are the top level of the treemap; the other sidebar sections carry the breakdowns.
/**
 * @param {Data} data
 * @returns {string}
 */
export function summary({ header, usage, asOf, main, nodes, sidebar }) {
  /** @param {CategoryNode} n */
  const nodeLine = (n) => '- ' + n.name + ': ' + rowSize({ value: n.value, ifLoaded: n.deferred }) + (n.note ? ' (' + n.note + ')' : '');
  const out = ['# Context treemap', [main.model, main.effort && main.effort + ' effort', usage, asOf, ...header].filter(Boolean).join(' · '), 'Sizes are tokens unless a section says otherwise.',
    '', '## Categories', ...nodes.filter((n) => !n.deferred && !n.empty).map(nodeLine)];
  const off = nodes.filter((n) => n.deferred || n.empty);
  if (off.length) out.push('', '## Not in context', sidebar.find((s) => s.off)?.note ?? 'None of this counts toward the total.', ...off.map(nodeLine));
  for (const s of sidebar.filter((s) => !s.copyOfNodes)) {
    out.push('', ...(s.title ? ['## ' + s.title] : []), ...(s.note ? [s.note] : []),
      ...s.rows.map((r) => { const title = rowTitle(r); return '- ' + r.name + ': ' + rowSize(r) + (r.name.includes(title) ? '' : ' (' + title + ')'); }));
  }
  return out.join('\n');
}
