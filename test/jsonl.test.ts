import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tx } from '../scripts/lib/types.d.ts';
import { lineNumber, readMore, readTranscript } from '../scripts/lib/jsonl.ts';

test('incremental transcript reads complete UTF-8 lines and detect same-size replacements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-jsonl-'));
  try {
    const path = join(dir, 'session.jsonl');
    const second = Buffer.from('{"text":"🙂"}\n');
    writeFileSync(path, '{"text":"old"}\n');
    const tx: Tx = { file: null, entries: null, offset: 0 };
    readTranscript(tx, path);
    appendFileSync(path, second.subarray(0, 10));
    assert.equal(readMore(tx, path), false);
    appendFileSync(path, second.subarray(10));
    assert.equal(readMore(tx, path), true);
    assert.deepEqual(tx.entries, [{ text: 'old' }, { text: '🙂' }]);
    const replacement = join(dir, 'replacement');
    writeFileSync(replacement, '{"text":"new"}\n{"text":"🙂"}\n');
    renameSync(replacement, path);
    assert.equal(readMore(tx, path), true);
    assert.deepEqual(tx.entries, [{ text: 'new' }, { text: '🙂' }]);
    writeFileSync(path, '{"text":"end"}\n');
    assert.equal(readMore(tx, path), true);
    assert.deepEqual(tx.entries, [{ text: 'end' }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('JSONL skips complete non-record JSON and continues at the correct byte offset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-jsonl-'));
  try {
    const path = join(dir, 'session.jsonl');
    writeFileSync(path, 'null\n42\n[]\n"string"\n{"type":"session_meta"}\n');
    const tx: Tx = { file: null, entries: null, offset: 0 };
    readTranscript(tx, path);
    assert.deepEqual(tx.entries, [{ type: 'session_meta' }]);
    assert.equal(lineNumber(tx.entries[0], 0), 5);
    appendFileSync(path, 'false\n\ninvalid json\n');
    assert.equal(readMore(tx, path), false);
    appendFileSync(path, '{"type":"response_item"}\n');
    assert.equal(readMore(tx, path), true);
    assert.deepEqual(tx.entries, [{ type: 'session_meta' }, { type: 'response_item' }]);
    assert.equal(lineNumber(tx.entries[1], 1), 9);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
