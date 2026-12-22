/** @import { TimelineRow } from './types.js' */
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
