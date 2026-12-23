import type { Entry } from '../../types.d.ts';

// Modern child threads mark the first ordinal of their own work after the inherited prefix.
// Older records can lack ordinals entirely; only then use their positional index.
export function threadStartIndex(entries: Entry[], startOrdinal: number | null | undefined) {
  if (!startOrdinal) return 0;
  if (!entries.some((entry) => Number.isSafeInteger(entry.ordinal))) return Math.min(startOrdinal, entries.length);
  const index = entries.findIndex((entry) => Number.isSafeInteger(entry.ordinal) && entry.ordinal >= startOrdinal);
  return index < 0 ? entries.length : index;
}
