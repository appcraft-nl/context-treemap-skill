// Subagents: each one writes a transcript of its own next to the session's (<session>/subagents/agent-<id>.jsonl),
// with a .meta.json beside it. Every entry there is a sidechain entry, and its requests are not main-thread ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveSession } from '../scripts/lib/providers/claude/messages.ts';
import { readEntries } from '../scripts/lib/jsonl.ts';
import { subagentsOf } from '../scripts/lib/providers/claude/transcript.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'home', '.claude', 'projects', '-fixture-project');
const session = join(dir, 'fixture-request.jsonl');
const agentFile = join(dir, 'fixture-request', 'subagents', 'agent-a1.jsonl');

test('subagentsOf lists the agents of a session with their meta', () => {
  assert.deepEqual(subagentsOf(session), [
    { id: 'a1', file: agentFile, name: 'lint-review', description: 'Review lint setup',
      agentType: 'general-purpose', model: 'fixture-model', finished: true, effort: 'low', toolUseId: null, parent: null, depth: 1 },
    // Started by a1: its meta names its parent; a nested agent may record no effort.
    { id: 'a2', file: join(dirname(agentFile), 'agent-a2.jsonl'), name: 'general-purpose', description: 'Reply nested',
      agentType: 'general-purpose', model: 'fixture-model', finished: true, effort: null, toolUseId: 'atu-nested', parent: 'a1', depth: 2 },
  ]);
  assert.deepEqual(subagentsOf(join(dir, 'fixture-exact.jsonl')), [], 'a session without subagents');
});

// Claude Code writes nested agents into the same flat folder; the list puts each one right after its parent.
test('nested agents follow their parent, whatever order they started in', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-agents-')), dir = join(tmp, 's', 'subagents');
  try {
    mkdirSync(dir, { recursive: true });
    const agent = (id: string, meta: Record<string, unknown>) => { writeFileSync(join(dir, 'agent-' + id + '.jsonl'), ''); writeFileSync(join(dir, 'agent-' + id + '.meta.json'), JSON.stringify(meta)); };
    agent('a0', { name: 'grandchild', parentAgentId: 'a5', spawnDepth: 3 });
    agent('a3', { name: 'second' });
    agent('a5', { name: 'child', parentAgentId: 'a7', spawnDepth: 2 });
    agent('a7', { name: 'first' });
    agent('a8', { name: 'orphan', parentAgentId: 'gone', spawnDepth: 2 });
    agent('b1', { name: 'loop-1', parentAgentId: 'b2' });
    agent('b2', { name: 'loop-2', parentAgentId: 'b1' });
    assert.deepEqual(subagentsOf(join(tmp, 's.jsonl')).map((a) => [a.name, a.parent, a.depth]),
      [['second', null, 1], ['first', null, 1], ['child', 'a7', 2], ['grandchild', 'a5', 3], ['orphan', null, 1],
        ['loop-1', null, 1], ['loop-2', 'b1', 2]]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// A skill run as an agent is described as "/<name>": no task of its own to show next to the name.
test('an agent has no description when it only repeats the name', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-agents-')), dir = join(tmp, 's', 'subagents');
  try {
    mkdirSync(dir, { recursive: true });
    const agent = (id: string, meta: Record<string, unknown>) => { writeFileSync(join(dir, 'agent-' + id + '.jsonl'), ''); writeFileSync(join(dir, 'agent-' + id + '.meta.json'), JSON.stringify(meta)); };
    agent('a1', { name: 'code-review', description: '/code-review' });
    agent('a2', { agentType: 'general-purpose', description: ' general-purpose ' });
    agent('a3', { agentType: 'general-purpose', description: ' Reuse review ' });
    assert.deepEqual(subagentsOf(join(tmp, 's.jsonl')).map((a) => a.description).sort(), ['', '', 'Reuse review']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('an agent transcript reads as its own conversation, with its own start split', () => {
  const live = liveSession(readEntries(agentFile).entries, { agent: true });
  assert.equal(live.exact, true);
  assert.equal(live.baseline, 12000);
  assert.equal(live.total, 12540);
  assert.equal(live.model, 'fixture-model');
  assert.ok(live.start, 'no start split from the agent\'s first request');
  const names = live.start.map((p) => p.name);
  for (const name of ['System prompt', 'Tool schemas at start', 'Environment & session']) assert.ok(names.includes(name), 'missing ' + name);
  assert.ok(!names.includes('Other at start'), names.join(', '));
  const tools = live.tools.flatMap((g) => g.children ?? [g]).map((t) => t.full);
  assert.deepEqual(tools, ['Read']);
  assert.ok(live.buckets["Claude's replies"] > 0);
});

test('the main session ignores an agent\'s requests and sidechain replies', () => {
  const live = liveSession(readEntries(session).entries);
  assert.equal(live.exact, true);
  assert.equal(live.total, 30030);
  assert.ok(live.start);
  assert.ok(!live.start.some((p) => p.name === 'Other at start'));
});
