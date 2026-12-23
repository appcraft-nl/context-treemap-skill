import type { TimelineRow } from './types.d.ts';
// The first of the rows `before` that `after` has otherwise (its tile, size, link to an agent …), or their count when
// none.
export function firstChanged(before: TimelineRow[], after: TimelineRow[]): number {
  const i = before.findIndex((r, i) => JSON.stringify(r) !== JSON.stringify(after[i]));
  return i < 0 ? before.length : i;
}
