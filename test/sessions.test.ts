// The project's earlier sessions, as the live page's picker lists them: newest first, named by when they started and
// their first prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Entry, Block } from '../scripts/lib/providers/claude/types.d.ts';
import type { SessionOption } from '../scripts/lib/types.d.ts';
import { promptOf, sessionLister } from '../scripts/lib/providers/claude/sessions.ts';

const user = (content: string | Block[], extra: Partial<Entry> = {}): Entry => ({ type: 'user', message: { role: 'user', content }, ...extra });

test('sessions: newest first, by start time and first prompt, including the current one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const write = (id: string, time: string, ...entries: Entry[]) => writeFileSync(join(dir, id + '.jsonl'),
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
      ['current', '2026-01-05T10:00:00.000Z', 'Now'],
      ['cmd', '2026-01-03T10:00:00.000Z', '/goal @goal.md'],
      ['blocks', '2026-01-02T10:00:00.000Z', 'Review the PR'],
      ['old', '2026-01-01T10:00:00.000Z', 'Fix the login bug'],
    ]);
    assert.ok(sessions.every((s) => s.size > 0));
    assert.deepEqual(sessions[3].agents.map((a) => [a.id, a.name, a.description, a.depth]), [['a1', 'helper', 'Help out', 1]]);
    assert.equal(list(join(dir, 'current.jsonl')), sessions, 'the same list until the folder changes');
    assert.deepEqual(list(join(dir, 'cmd.jsonl')).map((s) => s.id), ['current', 'cmd', 'blocks', 'old'], 'another current session');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session order compares start instants across timestamp formats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const write = (id: string, timestamp: string) => writeFileSync(join(dir, id + '.jsonl'), JSON.stringify({ ...user('Prompt'), timestamp }) + '\n');
    write('current', '2026-01-15T09:00:00Z');
    write('newer', '2026-01-15T09:00:00.500Z');
    write('older', '2026-01-15T10:00:00+02:00');
    assert.deepEqual(sessionLister()(join(dir, 'current.jsonl')).map((s) => s.id), ['newer', 'current', 'older']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the current session picker uses tracked agents even without transcript writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const current = join(dir, 'current.jsonl');
    writeFileSync(current, JSON.stringify(user('Now')) + '\n');
    const list = sessionLister();
    const agent = { id: 'a1', name: 'reviewer', description: 'Review', finished: false, parent: null, depth: 1 };
    const first = list(current, [agent]);
    assert.deepEqual(first[0].agents, [agent]);
    assert.equal(list(current, [{ ...agent }]), first, 'unchanged metadata reuses the picker list');
    const finished = { ...agent, finished: true };
    assert.deepEqual(list(current, [finished])[0].agents, [finished]);
    assert.deepEqual(list(current, [])[0].agents, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the picker includes all earlier sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const current = join(dir, 'current.jsonl');
    writeFileSync(current, '');
    for (let i = 0; i < 32; i++) {
      const timestamp = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
      writeFileSync(join(dir, `session-${i}.jsonl`), JSON.stringify({ ...user('Prompt'), timestamp }) + '\n');
    }
    assert.deepEqual(sessionLister()(current).map(s => s.id), [...Array.from({ length: 32 }, (_, i) => `session-${31 - i}`), 'current']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a first prompt is what the user typed, not what Claude Code adds', () => {
  assert.equal(promptOf(user('x'.repeat(100))).length, 80);
  assert.equal(promptOf(user('Summary', { isCompactSummary: true })), '');
  assert.equal(promptOf(user([{ type: 'tool_result', content: 'r' }])), '');
  assert.equal(promptOf({ type: 'assistant', message: { content: 'hi' } }), '');
});

test('a session is named by its first real prompt: past /clear, with ! commands as typed', () => {
  assert.equal(promptOf(user('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>')), '');
  assert.equal(promptOf(user('<command-name>/model</command-name><command-args>opus</command-args>')), '');
  assert.equal(promptOf(user('<command-message>init is analyzing…</command-message>\n<command-name>/init</command-name>')), '/init');
  assert.equal(promptOf(user('<bash-input>ls -la</bash-input>')), '!ls -la');
  assert.equal(promptOf(user('<bash-stdout>file.txt</bash-stdout><bash-stderr></bash-stderr>')), '');
});

test('earlier sessions leave out subprocesses, list prompts written later, and read past a large first line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-treemap-sessions-'));
  try {
    const line = (o: Entry) => JSON.stringify({ timestamp: '2026-01-01T10:00:00.000Z', ...o }) + '\n';
    writeFileSync(join(dir, 'print.jsonl'), line({ type: 'derived-from', sessions: [{ id: 'x', via: 'subprocess' }] })
      + line(user('<command-name>/context</command-name>')));
    writeFileSync(join(dir, 'cleared.jsonl'), line(user('<local-command-caveat>c</local-command-caveat>', { isMeta: true }))
      + line(user('<command-name>/clear</command-name>')) + line(user('The real question')));
    writeFileSync(join(dir, 'big.jsonl'), line(user('Paste: ' + 'x'.repeat(300 * 1024))));
    writeFileSync(join(dir, 'late.jsonl'), line({ type: 'file-history-snapshot' }));
    const list = sessionLister(), current = join(dir, 'current.jsonl');
    writeFileSync(current, line(user('Now')));
    const prompts = (l: SessionOption[]) => Object.fromEntries(l.map((s) => [s.id, s.prompt]));
    assert.deepEqual(prompts(list(current)), { current: 'Now', cleared: 'The real question', big: 'Paste: ' + 'x'.repeat(72) + '…' });
    appendFileSync(join(dir, 'late.jsonl'), line(user('Written later')));
    const realNow = Date.now;
    Date.now = () => realNow() + 60e3; // the next listing, without a file added
    try { assert.equal(prompts(list(current)).late, 'Written later'); } finally { Date.now = realNow; }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
