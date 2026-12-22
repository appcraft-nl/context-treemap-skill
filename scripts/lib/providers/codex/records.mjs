/** @import { Entry } from '../../types.js' */

// Modern child threads mark the first ordinal of their own work after the inherited prefix.
// Older records can lack ordinals entirely; only then use their positional index.
/**
 * @param {Entry[]} entries
 * @param {number | null | undefined} startOrdinal
 */
export function threadStartIndex(entries, startOrdinal) {
  if (!startOrdinal) return 0;
  if (!entries.some((entry) => Number.isSafeInteger(entry.ordinal))) return Math.min(startOrdinal, entries.length);
  const index = entries.findIndex((entry) => Number.isSafeInteger(entry.ordinal) && entry.ordinal >= startOrdinal);
  return index < 0 ? entries.length : index;
}
