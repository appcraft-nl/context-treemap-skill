import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexLive } from '../scripts/lib/providers/codex/context.ts';
import type { Detail, SkillDetail, ViewInputs } from '../scripts/lib/types.d.ts';
import { detailOf, required } from '../test-support/assertions.ts';
import { buildData } from '../scripts/lib/providers/codex/model.ts';

const tx = { file: null, entries: null, offset: 0, snapshotAt: -1 };
const inputs: ViewInputs<CodexLive> = { tx, editor: null,
  agents: [], agent: null, project: 'demo' };
const live = (extra: Partial<CodexLive> = {}): CodexLive => ({
  provider: 'codex', total: 2500, window: 10000, time: '2026-01-15T09:00:00Z', accuracy: 'reported',
  notes: ['Some prompt material is unavailable.'], model: 'codex-model', effort: 'high',
  nodes: [
    { name: 'Messages', value: 1000, children: [{ name: 'User prompts', value: 1000 }] },
    { name: 'Unattributed context', value: 1500 },
  ], details: new Map(), items: new Map(), counted: new Map(), ...extra,
});

test('Codex page reports the measured occupancy with an estimated breakdown and free space', () => {
  const { data } = buildData(live(), inputs);
  assert.equal(data.usage, '2.5k / 10k (25%)');
  assert.match(data.asOf, /reported/);
  assert.ok(data.header.some((s) => /estimated breakdown/i.test(s ?? '')));
  assert.equal(data.nodes.find((n) => n.empty)?.value, 7500);
  assert.equal(data.nodes.filter((n) => !n.empty).reduce((s, n) => s + n.value, 0), 2500);
  assert.ok(data.sidebar.some((s) => /prompt material is unavailable/.test(s.note ?? '')));
});

test('Codex page omits free space and percentage if the window is unknown', () => {
  const { data } = buildData(live({ window: null, accuracy: 'estimated' }), inputs);
  assert.match(data.usage, /^≈2.5k.*unknown/);
  assert.doesNotMatch(data.usage, /%/);
  assert.ok(!data.nodes.some((n) => n.empty));
});

test('Codex subagents use their own context window in the sidebar and view caption', () => {
  const child = { id: 'child', name: 'reviewer', description: 'Review', agentType: 'reviewer',
    model: 'child-model', effort: 'low', finished: false, parent: null, depth: 1, toolUseId: null, file: 'child.jsonl' };
  const childLive = live({ total: 600, window: 4000, model: 'child-model', effort: 'low' });
  const tracked = { agent: child, tx: { file: child.file, entries: [], offset: 0 }, live: childLive, total: 600 };
  const root = buildData(live(), { ...inputs, agents: [tracked] }).data;
  const row = required(root.sidebar.find((s) => s.title === 'Subagents')).rows[0];
  assert.equal(row.value, 600);
  assert.match(required(row.title), /600 \/ 4\.0k \(15%\)/);
  const childData = buildData(childLive, { ...inputs, agent: tracked }).data;
  assert.equal(childData.agent, 'child');
  assert.equal(childData.usage, '600 / 4.0k (15%)');
  assert.deepEqual(childData.main, { model: 'child-model', effort: 'low', usage: '600 (15%)' });
});

test('recorded Codex skill folders open the same local file metadata as Claude skills', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-skill-metadata-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: review\ndescription: Check a change.\n---\nRead the change.');
  writeFileSync(join(dir, 'notes.md'), 'References');
  const detail: SkillDetail = { kind: 'skill', name: 'review', dir, source: 'Recorded listing', tokens: 15, listing: 'Review changes' };
  const { data } = buildData(live({ details: new Map([['skill:review', detail]]) }), inputs);
  const skill = detailOf(data.details, 'skill:review');
  assert.equal(skill.description, 'Check a change.');
  assert.ok(required(skill.skillTokens) > 0);
  assert.ok(required(skill.files).some((f) => f.path === 'notes.md'));
  assert.equal(skill.tokens, 15, 'recorded context allocation is retained');
});

test('namespace ranking includes the declaration wrapper and disambiguates tool names', () => {
  const ref = 'tool:mcp__demo__lookup';
  const details = new Map<string, Detail>([
    ['server:demo', { kind: 'server', id: 'demo', name: 'demo', tools: ['mcp__demo__lookup'] }],
    [ref, { kind: 'tool', name: 'mcp__demo__lookup', server: 'demo', tokens: 80 }],
  ]);
  const nodes = [{ name: 'Tool definitions', value: 100, children: [
    { name: 'demo', ref: 'server:demo', value: 100, children: [
      { name: 'Namespace declaration', value: 20 },
      { name: 'lookup', full: 'mcp__demo__lookup', ref, value: 80 },
    ] },
  ] }];
  const { data } = buildData(live({ nodes, details }), inputs);
  const group = required(data.sidebar.find((s) => s.title === 'Recorded tool definitions by namespace')).rows[0];
  assert.equal(group.value, 100);
  assert.equal(group.tools, 1);
  const tool = required(data.sidebar.find((s) => s.title === 'Heaviest recorded tool definitions')).rows[0];
  assert.match(tool.name, /demo/);
  assert.equal(tool.value, 80);
});
