import { appendFileSync, closeSync, openSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Subagent } from '../scripts/lib/types.d.ts';
import { required } from '../test-support/assertions.ts';
import assert from 'node:assert/strict';
import { findCurrent, findSession, listSessions, listAgents, codexSessionIndex } from '../scripts/lib/providers/codex/sessions.ts';

const record = (type: string, payload: Record<string, unknown>) => ({ timestamp: '2026-03-01T10:00:00Z', type, payload });
const user = (text: string) => record('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } });
const ids = Array.from({ length: 10 }, (_, n) => `00000000-0000-4000-8000-00000000000${n}`);
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'codex-rollouts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function write(id: string, { date = '2026/03/01', archived = false, cwd = '/workspace/app', parent, ...other }: { date?: string; archived?: boolean; cwd?: string; parent?: string; [field: string]: unknown } = {}) {
    const file = join(home, archived ? 'archived_sessions' : `sessions/${date}`, `rollout-${date.replaceAll('/', '-')}-${id}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const meta: Record<string, unknown> = { id, timestamp: `${date.replaceAll('/', '-')}T10:00:00Z`, cwd, history_mode: 'paginated', ...other };
    if (parent) meta.source = { subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: 'Helper', agent_role: 'worker' } } };
    writeFileSync(file, [record('session_meta', meta), user(`Prompt for ${id}`)].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    return file;
  }
  return { home, write, index: codexSessionIndex(home) };
}

test('current identity uses exact thread metadata and prefers thread ID over shared root', (t) => {
  const { home, index, write } = fixture(t);
  const root = write(ids[0]);
  const child = write(ids[1], { parent: ids[0], session_id: ids[0] });
  assert.equal(index.findCurrent({ env: { CODEX_THREAD_ID: ids[1], CODEX_SESSION_ID: ids[0] } })!.file, child);
  assert.equal(index.findCurrent({ env: { CODEX_SESSION_ID: ids[0] } })!.file, root);
  assert.equal(index.findCurrent({ env: { CODEX_THREAD_ID: ids[0] + 'x', CODEX_SESSION_ID: ids[0] } }), null);
  assert.equal(index.findCurrent({ env: {} }), null);
  assert.equal(index.findCurrent({ id: ids[0], env: { CODEX_THREAD_ID: ids[1] } })!.file, root);
  assert.equal(findSession(ids[1], home)!.file, child);
  assert.equal(findCurrent({ env: { CODEX_HOME: home, CODEX_THREAD_ID: ids[1] } })!.file, child);
});

test('picker spans date directories and archives, excludes other projects and descendants; fork is independent', (t) => {
  const { index, write } = fixture(t);
  write(ids[0]); write(ids[1], { date: '2026/02/28', archived: true });
  write(ids[2], { date: '2026/02/25' }); write(ids[3], { cwd: '/workspace/elsewhere' });
  write(ids[4], { parent: ids[0] }); write(ids[5], { forked_from_id: ids[0], date: '2026/03/02' });
  const root = required(index.find(ids[0]));
  assert.deepEqual(index.listSessions(root).map((s) => s.id), [ids[5], ids[0], ids[1], ids[2]]);
  assert.deepEqual(index.listSessions(root).find((s) => s.id === ids[1])!.prompt, `Prompt for ${ids[1]}`);
  assert.equal(index.find(ids[1])!.archived, true);
  assert.equal(index.find(ids[5])!.forkedFrom, ids[0]);
  assert.equal(root.historyMode, 'paginated');
  assert.equal(index.find(ids[4])!.parent, ids[0]);
});

test('session order compares start instants across timestamp formats', (t) => {
  const { index, write } = fixture(t);
  write(ids[0], { timestamp: '2026-03-01T10:00:00Z' });
  write(ids[1], { timestamp: '2026-03-01T10:00:00.500Z' });
  write(ids[2], { timestamp: '2026-03-01T11:00:00+02:00' });
  const root = required(index.find(ids[0]));
  assert.deepEqual(index.listSessions(root).map((s) => s.id), [ids[1], ids[0], ids[2]]);
});

test('nested child threads use metadata ancestry even across workspaces and dated/archived files', (t) => {
  const { home, index, write } = fixture(t);
  write(ids[0]); write(ids[1], { parent: ids[0], cwd: '/worktree/a' }); write(ids[2], { parent: ids[1], archived: true });
  write(ids[3], { parent_thread_id: ids[0], agent_nickname: 'Peer' }); write(ids[4], { parent: ids[9] });
  const root = required(index.find(ids[0]));
  const shape = (agents: Subagent[]) => agents.map((a) => [a.id, a.parent, a.depth]);
  assert.deepEqual(shape(index.listAgents(root)), [[ids[1], null, 1], [ids[2], ids[1], 2], [ids[3], null, 1]]);
  assert.deepEqual(shape(index.listAgents(required(index.find(ids[1])))), [[ids[2], null, 1]]);
  assert.deepEqual(shape(listAgents(root, home)), shape(index.listAgents(root)));
  assert.deepEqual(listSessions(root, home).map((s) => s.id), [root.id]);
});

test('metadata ID must be authoritative even when filename differs', (t) => {
  const { index, write } = fixture(t);
  const file = write(ids[0], { id: ids[7] });
  assert.equal(index.find(ids[0]), null);
  assert.equal(index.find(ids[7])!.file, file);
});

test('child metadata precedes inherited history; child task title and lifecycle derive from its own records', (t) => {
  const { index, write } = fixture(t);
  const parent = write(ids[0]);
  const child = write(ids[1], { parent: ids[0] });
  writeFileSync(child, [record('session_meta', { id: ids[1], cwd: '/workspace/app', parent_thread_id: ids[0], subagent_history_start_ordinal: 3 }),
    record('session_meta', { id: ids[0], cwd: '/workspace/app' }), user('inherited prompt'), user('child task')].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const spawn = record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'spawn1', kind: 'started', agent_thread_id: ids[1] } });
  appendFileSync(parent, JSON.stringify(spawn) + '\n');
  const root = required(index.find(ids[0])), ref = required(index.find(ids[1]));
  assert.equal(ref.startOrdinal, 3);
  const [agent] = index.listAgents(root);
  assert.equal(agent.description, 'child task');
  assert.equal(agent.toolUseId, 'spawn1');
  assert.equal(agent.finished, false);
  appendFileSync(parent, JSON.stringify(record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'done1', kind: 'completed', agent_thread_id: ids[1] } })) + '\n');
  assert.equal(index.listAgents(root)[0].finished, true);
  assert.strictEqual(index.listSessions(root), index.listSessions(root));
});

test('a child task title uses the recorded history start ordinal even when earlier records are missing', (t) => {
  const { index, write } = fixture(t);
  const child = write(ids[1], { parent: ids[0] });
  writeFileSync(child, [
    { ...record('session_meta', { id: ids[1], cwd: '/workspace/app', parent_thread_id: ids[0], subagent_history_start_ordinal: 20 }), ordinal: 0 },
    { ...user('inherited prompt'), ordinal: 5 },
    { ...user('own prompt'), ordinal: 20 },
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  assert.equal(index.find(ids[1])!.prompt, 'own prompt');
});

test('workspace roots and history scope identify related local threads', (t) => {
  const { index, write } = fixture(t);
  write(ids[0], { cwd: '/workspace/app/packages/a', runtime_workspace_roots: ['/workspace/app'] });
  write(ids[1], { cwd: '/workspace/app' });
  write(ids[2], { cwd: '/workspace/other' });
  const root = required(index.find(ids[0]));
  assert.deepEqual(index.listSessions(root).map((s) => s.id), [ids[0], ids[1]]);
  assert.deepEqual(index.references({ scope: 'project', cwd: '/workspace/app' }).map((s) => s.id), [ids[0], ids[1]]);
  assert.equal(index.references({ scope: 'none' }).length, 0);
  assert.equal(index.references({ scope: 'all' }).length, 3);
});

test('the picker lists every thread by start date even when an older one was recently resumed', (t) => {
  const { index, write } = fixture(t);
  write(ids[0]);
  const older = '10000000-0000-4000-8000-000000000001';
  const resumed = write(older, { date: '2026/01/01' });
  utimesSync(resumed, new Date('2026-03-01'), new Date('2026-03-01'));
  for (let i = 0; i < 31; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 2));
    const id = '20000000-0000-4000-8000-' + String(i).padStart(12, '0');
    const file = write(id, { date: date.toISOString().slice(0, 10).replaceAll('-', '/') });
    utimesSync(file, date, date);
  }
  const picker = index.listSessions(required(index.find(ids[0])));
  assert.equal(picker.length, 33);
  assert.equal(picker.at(-1)?.id, older);
  assert.equal(picker.at(-2)?.id, '20000000-0000-4000-8000-000000000000');
});


test('open Codex threads are identified by an open writer descriptor, not stale lock files', (t) => {
  if (spawnSync('lsof', ['-v']).error) return t.skip('lsof unavailable');
  const { home, index, write } = fixture(t);
  write(ids[0]); write(ids[1]); write(ids[2]);
  const dir = join(home, 'thread-writer-locks');
  mkdirSync(dir);
  writeFileSync(join(dir, ids[1] + '.lock'), '');
  writeFileSync(join(dir, ids[2] + '.lock'), '');
  const fd = openSync(join(dir, ids[1] + '.lock'), 'r+');
  try {
    const listed = index.listSessions(required(index.find(ids[0])));
    assert.equal(listed.find(s => s.id === ids[1])!.open, true);
    assert.ok(!listed.find(s => s.id === ids[2])!.open);
  } finally { closeSync(fd); }
});
