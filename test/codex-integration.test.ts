import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Data, Entry, TimelineRow } from '../scripts/lib/types.d.ts';
import { detailOf, required } from '../test-support/assertions.ts';
import { content, get, nodesWithContent, subscribe, tokens } from '../test-support/serve-sandbox.ts';

const script = fileURLToPath(new URL('../scripts/context-treemap.ts', import.meta.url));
const rootId = '01900000-0000-7000-8000-000000000001';
const childId = '01900000-0000-7000-8000-000000000002';
const olderId = '01900000-0000-7000-8000-000000000003';
const time = '2026-01-15T09:00:00Z';
const record = (type: string, payload: Record<string, unknown>) => ({ timestamp: time, type, payload });
const line = (o: Entry) => JSON.stringify(o) + '\n';
const message = (id: string, role: string, text: string) => record('response_item', {
  type: 'message', id, role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
});
const usage = (input: number, output: number, window: number) => {
  const last = { input_tokens: input, output_tokens: output, cached_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: input + output };
  return record('event_msg', { type: 'token_count', info: {
    last_token_usage: last, total_token_usage: { ...last, total_tokens: 50000 }, model_context_window: window,
  } });
};

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-codex-'));
  const cwd = join(tmp, 'project'), home = join(tmp, 'home'), codexHome = join(tmp, 'custom-codex-home');
  mkdirSync(cwd); mkdirSync(home);
  const env = {
    HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    PATH: dirname(process.execPath), TZ: 'UTC', LANG: 'en_US.UTF-8',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const rollout = (id: string, date: string, model: string, records: Entry[], parent?: string) => {
    const dir = join(codexHome, 'sessions', ...date.split('-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-' + date + 'T09-00-00-' + id + '.jsonl');
    const meta = record('session_meta', {
      id, session_id: parent ?? id, cwd, cli_version: '0.179.0', history_mode: 'paginated', timestamp: date + 'T09:00:00Z',
      base_instructions: { text: 'Help the user with the demo.', provenance: 'default' },
      source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: 'reviewer', agent_role: 'reviewer', depth: 1 } } } : 'cli',
      ...(parent && { parent_thread_id: parent }),
    });
    writeFileSync(file, [meta, record('turn_context', { cwd, model, effort: 'high' }), ...records].map(line).join(''));
    return file;
  };
  const mainFile = rollout(rootId, '2026-01-15', 'demo-root', [
    message('prompt-root', 'user', 'Find the unique phrase.'),
    record('event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'visible-prompt', content: [{ type: 'text', text: 'Find the unique phrase.' }] } }),
    record('response_item', { type: 'function_call', id: 'tool-item', call_id: 'call-demo', name: 'lookup', namespace: 'mcp__demo', arguments: '{"query":"needle"}' }),
    { ...record('response_item', { type: 'function_call_output', id: 'result-item', call_id: 'call-demo', output: 'Unique phrase: sapphire.' }), timestamp: '2026-01-15T09:00:05Z' },
    record('response_item', { type: 'function_call', id: 'spawn-item', call_id: 'spawn-demo', name: 'spawn_agent', namespace: 'collaboration', arguments: '{"task":"Review the demo."}' }),
    record('event_msg', { type: 'item_completed', item: { type: 'SubAgentActivity', id: 'spawn-demo', kind: 'started', agent_thread_id: childId } }),
    record('response_item', { type: 'function_call_output', call_id: 'spawn-demo', output: '{"agent":"reviewer"}' }),
    message('reply-root', 'assistant', 'Found it.'),
    usage(980, 20, 10000),
  ]);
  rollout(childId, '2026-01-15', 'demo-child', [message('child-prompt', 'user', 'Review the demo.'), usage(580, 20, 4000)], rootId);
  rollout(olderId, '2026-01-12', 'demo-older', [message('older-prompt', 'user', 'Earlier project question.'), usage(470, 30, 8000)]);
  const cli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => execFileSync(process.execPath, [script, ...args], {
    cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const staticPage = (args: string[], extraEnv: NodeJS.ProcessEnv = {}): Data => {
    const out = join(tmp, 'snapshot.html');
    const stdout = cli([...args, '--static', '--no-open', ...(args.includes('--history') ? [] : ['--history', 'none']), '-o', out], extraEnv);
    assert.equal(stdout.split('\n')[0], out);
    const embedded = readFileSync(out, 'utf8').match(/^let DATA = (.*);$/m);
    assert.ok(embedded, 'HTML contains the page model');
    return JSON.parse(embedded[1]);
  };
  const cleanup = () => {
    // Stop only this fixture's servers. The child processes use the isolated fixture homes.
    try { cli(['--provider', 'codex', '--session', rootId, '--stop']); } catch {}
    try { cli(['--provider', 'claude', '--session', rootId, '--stop']); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  };
  return { cli, staticPage, cleanup, mainFile, cwd, env };
}

test('Codex CLI statically renders a selected thread from a custom home', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const data = f.staticPage(['--provider', 'codex', '--session', rootId]);
  assert.equal(data.main.model, 'demo-root');
  assert.match(data.asOf, /reported/);
  assert.equal(data.nodes.filter((n) => !n.empty && !n.deferred).reduce((n, node) => n + node.value, 0), 1000);
  assert.equal(data.nodes.find((n) => n.empty)?.value, 9000);
});

test('Codex auto detection prefers the current child thread over its root session', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const data = f.staticPage([], { CODEX_THREAD_ID: childId, CODEX_SESSION_ID: rootId });
  assert.equal(data.main.model, 'demo-child');
  assert.match(data.usage, /15%/);
});

test('an unresolved explicit Codex thread fails instead of opening a different thread', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const result = spawnSync(process.execPath, [script, '--provider', 'codex', '--session', '01900000-0000-7000-8000-000000000099', '--static', '--no-open'], {
    cwd: f.cwd, env: f.env, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /session|thread|transcript/i);
});

test('matching IDs from both providers require a choice and use independent live server state', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const claudeDir = join(f.env.HOME, '.claude', 'projects', f.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(claudeDir, { recursive: true });
  const sample = readFileSync(new URL('./fixtures/home/.claude/projects/-fixture-project/fixture-exact.jsonl', import.meta.url), 'utf8');
  const entries = sample.trim().split('\n').map((row) => ({ ...JSON.parse(row), sessionId: rootId, cwd: f.cwd }));
  writeFileSync(join(claudeDir, rootId + '.jsonl'), entries.map(line).join(''));
  const both = spawnSync(process.execPath, [script, '--static', '--no-open'], {
    cwd: f.cwd, env: { ...f.env, CLAUDE_CODE_SESSION_ID: rootId, CODEX_THREAD_ID: rootId }, encoding: 'utf8',
  });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /both Claude and Codex/i);
  const args = ['--session', rootId, '--serve', '--no-open', '--history', 'none'];
  const codexUrl = f.cli(['--provider', 'codex', ...args]).split('\n')[0];
  const claudeUrl = f.cli(['--provider', 'claude', ...args]).split('\n')[0];
  assert.notEqual(codexUrl, claudeUrl);
  f.cli(['--provider', 'codex', '--session', rootId, '--stop']);
  assert.equal((await get(claudeUrl + 'alive')).status, 204, 'stopping one provider keeps the other running');
});

test('an explicitly selected Claude session resolves history, skills and a fresh baseline in its own project', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const target = join(f.cwd, 'other-project');
  const skill = join(target, '.claude', 'skills', 'demo-skill');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: demo-skill\ndescription: Target project skill.\n---\nInstructions.');
  const directory = join(f.env.HOME, '.claude', 'projects', target.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(directory, { recursive: true });
  const sample = readFileSync(new URL('./fixtures/home/.claude/projects/-fixture-project/fixture-exact.jsonl', import.meta.url), 'utf8');
  const entries = sample.trim().split('\n').map((row) => ({ ...JSON.parse(row), sessionId: rootId, cwd: target }));
  writeFileSync(join(directory, rootId + '.jsonl'), entries.map(line).join(''));
  const args = ['--provider', 'claude', '--session', rootId, '--history', 'project'];
  const data = f.staticPage(args);
  assert.equal(detailOf(data.details, 'skill:demo-skill').dir, skill);
  assert.ok(data.sidebar.find((s) => s.title === 'Skills used')?.rows.some((r) => r.name === 'demo-skill'));
  if (process.platform !== 'win32') {
    const bin = join(f.env.HOME, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\n[ "$PWD" = "$EXPECTED_CWD" ] || exit 98\n/bin/cat "$FIXTURE_CONTEXT"\n', { mode: 0o755 });
    const md = fileURLToPath(new URL('./fixtures/context-print.md', import.meta.url));
    const fresh = f.staticPage([...args, '--fresh'], {
      PATH: [bin, f.env.PATH].join(delimiter), EXPECTED_CWD: realpathSync(target), FIXTURE_CONTEXT: md,
    });
    assert.ok(fresh.nodes.length);
  }
});

test('Codex serves live, searchable transcripts and independent earlier/child context views', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const cliArgs = ['--provider', 'codex', '--session', rootId, '--serve', '--no-open', '--history', 'none'];
  const url = f.cli(cliArgs).split('\n')[0];
  const main = subscribe(url + 'events?session=' + rootId);
  t.after(main.close);
  const data = await main.next();
  assert.equal(data.session, rootId);
  assert.equal(data.main.model, 'demo-root');
  const current = required(data.sessions.find((s) => s.id === rootId));
  assert.equal(current.time, '2026-01-15T09:00:00Z');
  assert.deepEqual(current.agents.map((a) => a.id), [childId]);
  assert.deepEqual(data.sessions.map((s) => s.id), [rootId, olderId]);
  const child = subscribe(url + 'events?session=' + rootId + '&agent=' + childId);
  const older = subscribe(url + 'events?session=' + olderId);
  t.after(child.close); t.after(older.close);
  const childModel = await child.next();
  assert.equal(childModel.session, rootId);
  assert.match(childModel.usage, /15%/);
  assert.equal(childModel.main.model, 'demo-child');
  assert.match((await older.next()).usage, /6%/);
  const timeline: { rows: TimelineRow[] } = JSON.parse((await get(url + 'transcript')).body);
  assert.equal(timeline.rows.filter((r) => r.kind === 'prompt' && r.summary.includes('Find the unique phrase')).length, 1);
  const call = timeline.rows.find((r) => r.kind === 'call' && r.tool?.includes('lookup'));
  assert.ok(call);
  assert.ok(timeline.rows.some((r) => r.kind === 'result' && r.answers === call.i));
  const callContent = required((await content(url, required(call.key))).body);
  const result = required(timeline.rows.find((row) => row.answers === call.i));
  assert.deepEqual(callContent[0].links, [{ entry: call.i, line: call.line }, { entry: result.i, line: result.line }]);
  const full = required((await content(url, required(call.key), callContent[0].i)).body);
  assert.deepEqual(full.sections.map((s) => s.source), [call, result].map((r) => ({ entry: r.i, line: r.line, time: r.time })));
  assert.deepEqual(full.sections.map((s) => s.tokens), [call.tokens, result.tokens]);
  const physicalLines = readFileSync(f.mainFile, 'utf8').split('\n');
  assert.match(physicalLines[required(call.line) - 1], /"id":"tool-item"/);
  assert.match(physicalLines[required(result.line) - 1], /"id":"result-item"/);
  const prompt = required(timeline.rows.find((r) => r.kind === 'prompt'));
  assert.deepEqual(required((await content(url, required(prompt.key))).body)[0].links, [{ entry: prompt.i, line: prompt.line }]);
  assert.equal(timeline.rows.find((r) => r.kind === 'call' && r.tool?.includes('spawn_agent'))?.agent, childId);
  assert.ok(JSON.parse((await get(url + 'transcript?q=sapphire')).body).hits.length);
  for (const tile of nodesWithContent(data)) {
    const result = await content(url, tile.content);
    assert.equal(result.status, 200);
    assert.equal(tokens(required(result.body)), tile.value, tile.name);
  }
  // A complete later usage sample changes context occupancy without creating a second server.
  appendFileSync(f.mainFile, line(message('reply-2', 'assistant', 'Final follow-up.')) + line(usage(1980, 20, 10000)));
  const updated = await main.next();
  assert.match(updated.usage, /20%/);
  assert.equal(f.cli(cliArgs).split('\n')[0], url);
});
