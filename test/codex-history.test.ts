import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Entry, SessionRef } from '../scripts/lib/types.d.ts';
import { required } from '../test-support/assertions.ts';
import { scanHistory } from '../scripts/lib/providers/codex/history.ts';

test('Codex history counts observed MCP calls and skill activity in its selected project', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ctx-codex-history-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const date = '2026-01-15', dir = join(home, 'sessions', '2026', '01', '15');
  mkdirSync(dir, { recursive: true });
  const record = (type: string, payload: Record<string, unknown>) => ({ timestamp: date + 'T09:00:00Z', type, payload });
  const call = (id: string, name: string, args: Record<string, unknown>, namespace?: string) => record('response_item', {
    type: 'function_call', call_id: id, name, namespace, arguments: JSON.stringify(args),
  });
  const visible = (type: string, fields: Record<string, unknown>) => record('event_msg', { type: 'item_completed', item: { type, ...fields } });
  const write = (id: string, cwd: string, records: Entry[], meta: Record<string, unknown> & { runtime_workspace_roots?: string[] } = {}): SessionRef & { workspaceRoots: string[] } => {
    const file = join(dir, 'rollout-' + date + '-' + id + '.jsonl');
    writeFileSync(file, [record('session_meta', { id, cwd, timestamp: date + 'T09:00:00Z', source: 'cli', ...meta }),
      ...records].map((record, ordinal) => JSON.stringify({ ...record, ordinal })).join('\n') + '\n');
    return { provider: 'codex', id, cwd, file, workspaceRoots: meta.runtime_workspace_roots ?? [] };
  };
  const root = write('01900000-0000-7000-8000-000000000001', '/project/packages/a', [
    call('search-1', 'search', { q: 'a' }, 'mcp__demo'),
    visible('McpToolCall', { id: 'search-1', server: 'demo', tool: 'search' }),
    call('search-2', 'search', { q: 'b' }, 'mcp__demo'),
    call('read-1', 'read_file', { path: '/skills/review/SKILL.md' }),
    visible('CommandExecution', { id: 'shell-read', command: ['/bin/zsh', '-lc', 'cat /skills/review/SKILL.md'], status: 'completed', exit_code: 0 }),
    call('write-1', 'write_file', { path: '/skills/never-fired/SKILL.md' }),
    visible('UserMessage', { id: 'prompt', content: [{ type: 'skill', name: 'review', path: '/skills/review/SKILL.md' }] }),
  ], { runtime_workspace_roots: ['/project'] });
  write('01900000-0000-7000-8000-000000000003', '/project/packages/b', [
    call('search-1', 'search', { q: 'a' }, 'mcp__demo'),
    call('child-search', 'search', { q: 'c' }, 'mcp__demo'),
  ], { parent_thread_id: root.id, subagent_history_start_ordinal: 2, runtime_workspace_roots: ['/project'] });
  write('01900000-0000-7000-8000-000000000002', '/other', [call('other', 'fetch', {}, 'mcp__other')]);
  assert.equal(scanHistory('none', 0, root), null);
  const project = required(scanHistory('project', 0, root));
  assert.equal(project.sessions, 2);
  assert.deepEqual([...required(project.groupCalls)], [['demo', 3]]);
  assert.deepEqual([...project.skillCalls], [['review', 3]]);
  const all = required(scanHistory('all', 0, root));
  assert.equal(all.sessions, 3);
  assert.equal(required(all.groupCalls).get('other'), 1);
});
