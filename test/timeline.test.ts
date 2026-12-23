// The transcript view's rows (timeline.ts) on the fixture sessions: every entry in file order, each block its own
// row, results paired with their calls, rows chipped with the tile that counts them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveSession } from '../scripts/lib/providers/claude/messages.ts';
import { timeline } from '../scripts/lib/providers/claude/timeline.ts';
import type { Entry } from '../scripts/lib/providers/claude/types.d.ts';
import { required } from '../test-support/assertions.ts';
import { readEntries } from '../scripts/lib/jsonl.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'home', '.claude', 'projects', '-fixture-project');
const rowsOf = (file: string, opts?: Parameters<typeof liveSession>[1]) => { const entries = readEntries(join(dir, file)).entries; return timeline(entries, liveSession(entries, opts)); };

for (const file of ['fixture-exact.jsonl', 'fixture-estimate.jsonl', 'fixture-request.jsonl', 'fixture-request/subagents/agent-a1.jsonl']) {
  test('timeline rows: ' + file, (t) => {
    const { rows } = rowsOf(file, { agent: file.includes('subagents') });
    // File order: the entry indices never go back, and every entry has a row.
    assert.ok(rows.every((r, i) => i === r.i && (i === 0 || r.at >= rows[i - 1].at)));
    assert.equal(new Set(rows.map((r) => r.at)).size, readEntries(join(dir, file)).entries.length);
    // A result follows the call it answers, which names the same tool.
    for (const r of rows.filter((r) => r.answers != null)) {
      assert.equal(rows[required(r.answers)].kind, 'call');
      assert.ok(required(r.answers) < r.i);
      assert.equal(rows[required(r.answers)].tool, r.tool);
    }
    t.assert.snapshot(rows.map((r) => [r.at, r.kind, r.summary, r.tokens, r.key ?? '', r.answers ?? '']));
  });
}

test('a row in full has the content view\'s sections', () => {
  const { rows, full } = rowsOf('fixture-exact.jsonl');
  const call = required(rows.find((r) => r.kind === 'call' && r.tool === 'mcp__acme__search'));
  assert.deepEqual(required(full(call.i)).sections, [{ label: 'Input', tokens: call.tokens, input: { q: 'docs' } }]);
  const result = required(rows.find((r) => r.answers === call.i));
  assert.equal(required(full(result.i)).sections[0].label, 'Result');
  assert.match(required(required(full(result.i)).sections[0].text), /^Result line about the fixture docs/);
  const raw = required(rows.find((r) => r.kind === 'raw'));
  assert.equal(JSON.parse(required(required(full(raw.i)).sections[0].text)).type, raw.summary.split(' · ')[0].replace('sidechain ', ''));
  assert.equal(full(rows.length), null);
});

// Search finds a row by what it shows in full, case ignored: a call by its arguments, a result by its text.
test('search finds the rows whose text holds the query', () => {
  const { rows, full, search } = rowsOf('fixture-exact.jsonl');
  const call = required(rows.find((r) => r.kind === 'call' && r.tool === 'mcp__acme__search'));
  const result = required(rows.find((r) => r.answers === call.i));
  const hits = search('FIXTURE DOCS');
  assert.ok(hits.includes(result.i), 'a result by its text');
  assert.ok(hits.every((i, n) => n === 0 || i > hits[n - 1]), 'in order');
  for (const i of hits) assert.match(JSON.stringify(full(i)) + rows[i].summary, /fixture docs/i);
  assert.ok(search('docs').includes(call.i), 'a call by its arguments');
  assert.ok(search('q').includes(call.i), 'a call by an argument\'s name');
  assert.deepEqual(search('no such text anywhere'), []);
  assert.deepEqual(search(''), []);
});

test('a call that started a subagent names it', () => {
  const entries = readEntries(join(dir, 'fixture-request.jsonl')).entries;
  const { rows } = timeline(entries, liveSession(entries), (id) => (id ? 'agent-of-' + id : undefined));
  const calls = rows.filter((r) => r.kind === 'call');
  assert.ok(calls.length && calls.every((r) => r.agent?.startsWith('agent-of-')));
});

test('rows tell what the user typed from what Claude Code added in their name', () => {
  const at = (o: Entry): Entry => ({ timestamp: '2026-01-01T10:00:00.000Z', type: 'user', ...o });
  const entries = [
    at({ message: { content: '<command-message>init is analyzing…</command-message>\n<command-name>/init</command-name>' } }),
    at({ message: { content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'fix the bug' }] } }),
    at({ message: { content: '<bash-input>ls</bash-input>' } }),
    at({ message: { content: '<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>' } }),
  ];
  const { rows } = timeline(entries, { ...liveSession([]), items: new Map() });
  assert.deepEqual(rows.map((r) => [r.kind, r.summary]), [['prompt', '/init'], ['system', '<system-reminder>x</system-reminder>'],
    ['prompt', 'fix the bug'], ['prompt', '!ls'], ['system', '<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>']]);
});

// A result row names the file its call read or wrote, so the page colours it in that file's language.
test('a result row in full names its call\'s file', () => {
  const entries = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'read it' } },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/a.py' } }],
      usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '1\tx = None' }] } },
  ];
  const { rows, full } = timeline(entries, liveSession(entries, {}));
  const result = required(rows.find((r) => r.kind === 'result'));
  assert.equal(required(full(result.i)).sections[0].path, '/w/a.py');
});

// A screenshot a tool returned shows in the result's section, as the content view shows it, after the result's text.
test('a result in full carries the images it returned', () => {
  const png = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' };
  const entries = [
    { type: 'user', timestamp: '2026-01-15T09:00:00.000Z', message: { role: 'user', content: 'Take a screenshot.' } },
    { type: 'assistant', timestamp: '2026-01-15T09:00:01.000Z', message: { role: 'assistant', id: 'msg_1',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'computer', input: { action: 'screenshot' } }] } },
    { type: 'user', timestamp: '2026-01-15T09:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result',
      tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Captured.' }, { type: 'image', source: png }] }] } },
  ];
  const { rows, full } = timeline(entries, liveSession(entries));
  const [s] = required(full(required(rows.find((r) => r.kind === 'result')).i)).sections;
  assert.equal(s.text, 'Captured.\n[image]');
  assert.deepEqual(s.images, ['data:image/png;base64,iVBORw0KGgo=']);
});


test('Claude content selections locate their exact transcript blocks, including calls and string messages', () => {
  const entries = readEntries(join(dir, 'fixture-exact.jsonl')).entries;
  const live = liveSession(entries);
  const { rows, contentSectionEntries } = timeline(entries, live);
  for (const [key, items] of required(live.items)) {
    for (const [index, item] of items.entries()) {
      const [entry] = contentSectionEntries(key, index);
      if ('text' in item) assert.equal(entry, undefined);
      else if ('input' in item && item.use) {
        assert.equal(rows[required(entry)].kind, 'call');
        assert.equal(rows[required(entry)].tool, item.use.name);
      } else if ('block' in item || 'attachment' in item) {
        assert.ok(entry != null, key + ' ' + index);
      }
    }
  }
});
