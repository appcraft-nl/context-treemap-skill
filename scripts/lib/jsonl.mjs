// Incremental JSONL reading shared by local transcript providers. Offsets count bytes, so incomplete UTF-8 lines
// stay on disk until their newline arrives. Detect truncation and replacement before continuing an existing cursor.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
/** @import { Entry, ServedTx, Tx } from './types.js' */
/** @import { Stats } from 'node:fs' */
/** @typedef {{ stat: Stats, head: Buffer, tail: Buffer }} Checkpoint */
/** @type {WeakMap<Tx, Checkpoint>} */
const checkpoints = new WeakMap();
const SAMPLE_BYTES = 4096;

/** @param {number} fd @param {number} from @param {number} length */
function readBytes(fd, from, length) {
  const buf = Buffer.alloc(Math.max(0, length));
  let n = 0;
  while (n < buf.length) {
    const count = readSync(fd, buf, n, buf.length - n, from + n);
    if (!count) break;
    n += count;
  }
  return buf.subarray(0, n);
}
/** @param {number} fd @param {number} from @param {number} length */
function completeLines(fd, from, length) {
  const buf = readBytes(fd, from, length), end = buf.lastIndexOf(10) + 1;
  /** @type {Entry[]} */
  const entries = [];
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object' && !Array.isArray(record)) entries.push(record);
    } catch {}
  }
  return { entries, next: from + end };
}
/**
 * The records of complete lines starting at a byte offset, optionally limited to a transcript head.
 * @param {string} file
 * @param {number} [from]
 * @param {number} [max]
 * @returns {{ entries: Entry[], next: number, size: number }}
 */
export function readEntries(file, from = 0, max = Infinity) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    return { ...completeLines(fd, from, Math.min(size - from, max)), size };
  } finally { closeSync(fd); }
}
/** @param {Tx} tx @param {number} fd @param {Stats} stat */
function checkpoint(tx, fd, stat) {
  const length = Math.min(SAMPLE_BYTES, tx.offset);
  checkpoints.set(tx, { stat, head: readBytes(fd, 0, length), tail: readBytes(fd, tx.offset - length, length) });
}
/** @param {Tx} tx @param {string} file @param {number} fd @param {Stats} stat */
function reset(tx, file, fd, stat) {
  const { entries, next } = completeLines(fd, 0, stat.size);
  Object.assign(tx, { file, entries, offset: next, revision: (tx.revision ?? 0) + 1 });
  checkpoint(tx, fd, stat);
}
/** @param {Tx} tx @param {string} file */
export function readTranscript(tx, file) {
  const fd = openSync(file, 'r');
  try { reset(tx, file, fd, fstatSync(fd)); } finally { closeSync(fd); }
}
/** @param {ServedTx} tx @param {string} file @returns {boolean} whether the transcript changed */
export function readMore(tx, file) {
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
    const { entries, next } = completeLines(fd, tx.offset, stat.size - tx.offset);
    tx.entries.push(...entries); tx.offset = next;
    if (entries.length) tx.revision = (tx.revision ?? 0) + 1;
    checkpoint(tx, fd, stat);
    return entries.length > 0;
  } finally { closeSync(fd); }
}
