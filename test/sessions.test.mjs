// The project's earlier sessions, as the live page's picker lists them: newest first, named by when they started and
// their first prompt, without the current one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promptOf, sessionLister } from '../scripts/lib/sessions.mjs';

const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });

test('earlier sessions: newest first, by start time and first prompt, without the current one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const write = (id, time, ...entries) => writeFileSync(join(dir, id + '.jsonl'),
      entries.map((e) => JSON.stringify({ timestamp: time, sessionId: id, ...e })).join('\n') + '\n');
    write('old', '2026-01-01T10:00:00.000Z', { type: 'permission-mode' }, user('<local-command-caveat>Caveat</local-command-caveat>'),
      user('  Fix the login bug\nand more'));
    write('cmd', '2026-01-03T10:00:00.000Z', user('<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>@goal.md</command-args>'));
    write('blocks', '2026-01-02T10:00:00.000Z', user('meta', { isMeta: true }),
      user([{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'Review the PR' }]));
    write('empty', '2026-01-04T10:00:00.000Z', { type: 'summary', summary: 'x' });
    write('current', '2026-01-05T10:00:00.000Z', user('Now'));
    mkdirSync(join(dir, 'old', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'old', 'subagents', 'agent-a1.jsonl'), '');
    writeFileSync(join(dir, 'old', 'subagents', 'agent-a1.meta.json'), JSON.stringify({ name: 'helper', description: 'Help out' }));

    const list = sessionLister();
    const sessions = list(join(dir, 'current.jsonl'));
    assert.deepEqual(sessions.map((s) => [s.id, s.time, s.prompt]), [
      ['cmd', '2026-01-03T10:00:00.000Z', '/goal @goal.md'],
      ['blocks', '2026-01-02T10:00:00.000Z', 'Review the PR'],
      ['old', '2026-01-01T10:00:00.000Z', 'Fix the login bug'],
    ]);
    assert.ok(sessions.every((s) => s.size > 0));
    assert.deepEqual(sessions[2].agents.map((a) => [a.id, a.name, a.description, a.depth]), [['a1', 'helper', 'Help out', 1]]);
    assert.equal(list(join(dir, 'current.jsonl')), sessions, 'the same list until the folder changes');
    assert.deepEqual(list(join(dir, 'cmd.jsonl')).map((s) => s.id), ['current', 'blocks', 'old'], 'another current session');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a first prompt is what the user typed, not what Claude Code adds', () => {
  assert.equal(promptOf(user('x'.repeat(100))).length, 80);
  assert.equal(promptOf(user('Summary', { isCompactSummary: true })), '');
  assert.equal(promptOf(user([{ type: 'tool_result', content: 'r' }])), '');
  assert.equal(promptOf({ type: 'assistant', message: { content: 'hi' } }), '');
});
