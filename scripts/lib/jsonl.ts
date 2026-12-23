// Incremental JSONL reading shared by local transcript providers. Offsets count bytes, so incomplete UTF-8 lines
// stay on disk until their newline arrives. Detect truncation and replacement before continuing an existing cursor.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { Entry, ServedTx, Tx } from './types.d.ts';
import type { Stats } from 'node:fs';
export type Checkpoint = { stat: Stats, head: Buffer, tail: Buffer, lines: number };
const checkpoints: WeakMap<Tx, Checkpoint> = new WeakMap();
const SAMPLE_BYTES = 4096;
// Keep the physical file line separate from the record itself, including skipped invalid and blank lines.
const lineNumbers = new WeakMap<Entry, number>();
export const lineNumber = (entry: Entry, index: number) => lineNumbers.get(entry) ?? index + 1;

function readBytes(fd: number, from: number, length: number) {
  const buf = Buffer.alloc(Math.max(0, length));
  let n = 0;
  while (n < buf.length) {
    const count = readSync(fd, buf, n, buf.length - n, from + n);
    if (!count) break;
    n += count;
  }
  return buf.subarray(0, n);
}
function linesBefore(fd: number, offset: number) {
  let lines = 0;
  for (let from = 0; from < offset; from += 65536) {
    for (const byte of readBytes(fd, from, Math.min(65536, offset - from))) if (byte === 10) lines++;
  }
  return lines;
}
function completeLines(fd: number, from: number, length: number, lines: number) {
  const buf = readBytes(fd, from, length), end = buf.lastIndexOf(10) + 1;
  const entries: Entry[] = [];
  for (const line of buf.subarray(0, end).toString('utf8').split('\n').slice(0, -1)) {
    lines++;
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object' && !Array.isArray(record)) {
        lineNumbers.set(record, lines); entries.push(record);
      }
    } catch {}
  }
  return { entries, next: from + end, lines };
}
// The records of complete lines starting at a byte offset, optionally limited to a transcript head.
export function readEntries(file: string, from: number = 0, max: number = Infinity): { entries: Entry[], next: number, size: number } {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const { entries, next } = completeLines(fd, from, Math.min(size - from, max), linesBefore(fd, from));
    return { entries, next, size };
  } finally { closeSync(fd); }
}
function checkpoint(tx: Tx, fd: number, stat: Stats, lines: number) {
  const length = Math.min(SAMPLE_BYTES, tx.offset);
  checkpoints.set(tx, { stat, head: readBytes(fd, 0, length), tail: readBytes(fd, tx.offset - length, length), lines });
}
function reset(tx: Tx, file: string, fd: number, stat: Stats) {
  const { entries, next, lines } = completeLines(fd, 0, stat.size, 0);
  Object.assign(tx, { file, entries, offset: next, revision: (tx.revision ?? 0) + 1 });
  checkpoint(tx, fd, stat, lines);
}
export function readTranscript(tx: Tx, file: string): asserts tx is ServedTx {
  const fd = openSync(file, 'r');
  try { reset(tx, file, fd, fstatSync(fd)); } finally { closeSync(fd); }
}
// whether the transcript changed
export function readMore(tx: ServedTx, file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd), previous = checkpoints.get(tx);
    const old = previous?.stat;
    const sameFile = tx.file === file && (!old || (old.dev === stat.dev && old.ino === stat.ino));
    const sameStamp = old && old.size === stat.size && old.mtimeMs === stat.mtimeMs && old.ctimeMs === stat.ctimeMs;
    if (sameFile && sameStamp) return false;
    const revised = old && stat.size <= old.size;
    const prefixChanged = previous && (!previous.head.equals(readBytes(fd, 0, previous.head.length))
      || !previous.tail.equals(readBytes(fd, tx.offset - previous.tail.length, previous.tail.length)));
    if (!sameFile || stat.size < tx.offset || revised || prefixChanged) { reset(tx, file, fd, stat); return true; }
    const { entries, next, lines } = completeLines(fd, tx.offset, stat.size - tx.offset, previous?.lines ?? linesBefore(fd, tx.offset));
    tx.entries.push(...entries); tx.offset = next;
    if (entries.length) tx.revision = (tx.revision ?? 0) + 1;
    checkpoint(tx, fd, stat, lines);
    return entries.length > 0;
  } finally { closeSync(fd); }
}
