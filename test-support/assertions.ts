import assert from 'node:assert/strict';
import type { Detail } from '../scripts/lib/types.d.ts';

// Fixtures often assert properties of a particular node or record. Fail at the lookup if it is missing.
export function required<T>(value: T | null | undefined, message = 'Expected a fixture value'): T {
  assert.ok(value != null, message);
  return value;
}

export function detailOf<K extends Detail['kind']>(details: Record<string, Detail> | null, key: `${K}:${string}`): Extract<Detail, { kind: K }> {
  const detail = required(details?.[key], `Missing detail ${key}`);
  assert.equal(detail.kind, key.split(':')[0]);
  return detail as Extract<Detail, { kind: K }>;
}
