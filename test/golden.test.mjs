// Golden tests: run the script end to end on synthetic fixtures and snapshot the page model it embeds.
// Update the snapshots after an intended change with: node --test --test-update-snapshots
//
// The script runs in a sealed environment: HOME points at test/fixtures/home, the environment is built from scratch
// (so a CLAUDE_CODE_SESSION_ID from the calling session can't leak in), and a stub `claude` comes first on PATH and
// fails, so the test can never fall back to `claude -p /context` and read the real setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.mjs');
const fixtures = join(here, 'fixtures');
const home = join(fixtures, 'home');

// `home`: the HOME to run in (default: the fixture home).
// `claudeOutput`: a fixture the stub `claude` prints instead of failing, standing in for `claude -p /context`.
// Returns the page model the HTML embeds; `runFull` also returns the summary printed after the path.
// Runs are deterministic and callers only read the result, so each distinct run happens once.
const run = (...a) => runFull(...a).data;
const runs = new Map();
function runFull(args, opts = {}) {
  const key = JSON.stringify([args, opts]);
  if (!runs.has(key)) runs.set(key, runOnce(args, opts));
  return runs.get(key);
}
function runOnce(args, { sessionId, claudeOutput, home: homeDir = home } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-test-'));
  try {
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'claude.cmd'), claudeOutput ? `@type "${claudeOutput}"\r\n` : '@echo stub claude must not run 1>&2\r\n@exit /b 97\r\n');
    } else {
      writeFileSync(join(bin, 'claude'), claudeOutput ? `#!/bin/sh\n/bin/cat '${claudeOutput}'\n` : '#!/bin/sh\necho "stub claude must not run" >&2\nexit 97\n');
      chmodSync(join(bin, 'claude'), 0o755);
    }
    const out = join(tmp, 'out.html');
    const env = {
      PATH: [bin, dirname(process.execPath)].join(delimiter),
      HOME: homeDir, USERPROFILE: homeDir, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      ...(sessionId && { CLAUDE_CODE_SESSION_ID: sessionId }),
    };
    const stdout = execFileSync(process.execPath, [script, ...args, '-o', out, '--no-open'], { cwd: tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const [path, ...rest] = stdout.split('\n');
    assert.equal(path, out);
    const m = readFileSync(out, 'utf8').match(/^const DATA = (.*);$/m);
    assert.ok(m, 'page has no DATA line');
    return { data: JSON.parse(m[1]), summary: rest.join('\n').trim() };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('saved interactive /context output', (t) => {
  t.assert.snapshot(run([join(fixtures, 'context-interactive.md'), '--history', 'none']));
});

test('saved `claude -p /context` output (lists every MCP tool, all treated as deferred)', (t) => {
  t.assert.snapshot(run([join(fixtures, 'context-print.md'), '--history', 'none']));
});

test('live session with API usage (exact split)', (t) => {
  t.assert.snapshot(run(['--history', 'none'], { sessionId: 'fixture-exact' }));
});

test('live session without usage (estimated split)', (t) => {
  t.assert.snapshot(run(['--history', 'none'], { sessionId: 'fixture-estimate' }));
});

test('history across all projects: skills fired, never-fired skills, never-called servers', (t) => {
  t.assert.snapshot(run([join(fixtures, 'context-interactive.md'), '--history', 'all']));
});

test('history with a `claude -p` dump (guessed deferral)', (t) => {
  t.assert.snapshot(run([join(fixtures, 'context-print.md'), '--history', 'all']));
});

test('estimated split counts attachments sent to the model, like the exact split does', () => {
  // Since the last compaction, every attachment except Claude Code's own records is text the model saw (≈ chars/4).
  const lines = readFileSync(join(home, '.claude', 'projects', '-fixture-project', 'fixture-estimate.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const start = lines.findLastIndex((o) => o.subtype === 'compact_boundary') + 1;
  const expected = lines.slice(start)
    .filter((o) => o.type === 'attachment' && !['prompt_snapshot', 'deferred_tools_record'].includes(o.attachment.type))
    .reduce((s, o) => s + Math.ceil(JSON.stringify(o.attachment).length / 4), 0);
  assert.ok(expected > 0, 'fixture has no attachments to count');
  const messages = run(['--history', 'none'], { sessionId: 'fixture-estimate' }).nodes.find((n) => n.name === 'Messages');
  assert.equal(messages.children.find((c) => c.name === 'System reminders & attachments').value, expected);
});

test('exact split weighs redacted thinking like thinking when the reply has no thinking_tokens', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-redacted' });
  assert.match(data.header[2], /^exact/);
  const parts = data.nodes.find((n) => n.name === 'Messages').children;
  assert.ok(parts.find((c) => c.name === 'Thinking').value > 0, 'redacted thinking got no share of the reply');
});

test('live session with a recorded first request (start split from api-request-shape)', (t) => {
  t.assert.snapshot(run(['--history', 'none'], { sessionId: 'fixture-request' }));
});

test('the recorded first request explains the whole start of the context', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const names = data.nodes.map((n) => n.name);
  assert.ok(!names.includes('Other at start'), 'nothing should be left unexplained');
  for (const name of ['System prompt', 'Tool schemas at start', 'Deferred tool names', 'Agent listing', 'MCP server instructions',
    'Skills', 'Memory files', 'Environment & session', 'Compaction summary']) assert.ok(names.includes(name), 'missing ' + name);
  // /context's own fixed tool categories are replaced by what the request actually sent.
  for (const name of ['System tools', 'MCP tools (loaded)']) assert.ok(!names.includes(name), name + ' should be replaced');
  const tools = data.nodes.find((n) => n.name === 'Tool schemas at start');
  const toolNames = tools.children.flatMap((g) => g.children.map((c) => c.full));
  assert.deepEqual(toolNames.sort(), ['Bash', 'Read', 'mcp__acme__fetch', 'mcp__claude_ai_Notes__create_note']); // not the deferred stub
  const deferredNames = data.nodes.find((n) => n.name === 'Deferred tool names').children.flatMap((g) => g.children.map((c) => c.full));
  assert.deepEqual(deferredNames.sort(), ['CronCreate', 'mcp__acme__export', 'mcp__ledger__balance', 'mcp__widgets__render']);
  // Everything in the window adds up to the last reply's exact context: 29,980 + 10 read + 40 output.
  const used = data.nodes.filter((n) => !n.deferred && !n.empty).reduce((s, n) => s + n.value, 0);
  assert.ok(Math.abs(used - 30030) <= names.length, 'window adds up to ' + used);
  // The first prompt joins the messages instead of hiding in the start.
  const you = (d) => d.nodes.find((n) => n.name === 'Messages').children.find((c) => c.name === 'Your messages & commands').value;
  assert.ok(you(data) > you(run(['--history', 'none'], { sessionId: 'fixture-exact' })), 'first prompt not counted in Messages');
});

test('the start split names the Claude Code version and raises no warning when every section is found', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.match(data.header.at(-1), /start split from the first request \(Claude Code 2\.1\.340\)/);
  assert.ok(!data.sidebar.some((s) => s.title === 'Check the start split'));
});

test('a reworded section heading raises a warning instead of failing silently', () => {
  // Same session, but the skills listing opens with a heading the split doesn't know.
  const data = run(['--history', 'none'], { sessionId: 'fixture-request-drift' });
  assert.ok(!data.nodes.some((n) => n.name === 'Skills'), 'the reworded section should not be recognized');
  const warnings = data.sidebar.filter((s) => s.title === 'Check the start split').map((s) => s.note).join(' ');
  assert.match(warnings, /no "Skills" section/);
  assert.match(warnings, /last verified on Claude Code \d+\.\d+\.\d+/);
  // The fixture's request is from the verified version, so no "this session is" aside.
  const verified = warnings.match(/last verified on Claude Code (\S+?)[;)]/)[1];
  assert.equal(verified, '2.1.340');
  assert.doesNotMatch(warnings, /this session is/);
});

test('a warning names the session version when it differs from the last verified one', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ctx-treemap-home-'));
  try {
    // A copy of the drift fixture whose request comes from a newer Claude Code.
    const dir = join(tmpHome, '.claude', 'projects', '-fixture-project');
    mkdirSync(dir, { recursive: true });
    const src = readFileSync(join(home, '.claude', 'projects', '-fixture-project', 'fixture-request-drift.jsonl'), 'utf8');
    writeFileSync(join(dir, 'fixture-request-drift.jsonl'), src.replaceAll('"version":"2.1.340"', '"version":"9.9.9"'));
    const data = run(['--history', 'none'], { sessionId: 'fixture-request-drift', home: tmpHome });
    const warnings = data.sidebar.filter((s) => s.title === 'Check the start split').map((s) => s.note).join(' ');
    assert.match(warnings, /last verified on Claude Code 2\.1\.340; this session is 9\.9\.9/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('live session with --fresh takes the categories from `claude -p /context`', (t) => {
  // The session's own /context output is ignored, so no loaded tool is taken out of MCP tools.
  t.assert.snapshot(run(['--history', 'none', '--fresh'], { sessionId: 'fixture-exact', claudeOutput: join(fixtures, 'context-print.md') }));
});

test('a live session without a /context output never runs claude', () => {
  // fixture-older has no "## Context Usage" entry, so the script reaches for `claude -p /context` and hits the stub.
  assert.throws(() => run(['--history', 'none'], { sessionId: 'fixture-older' }), /stub claude must not run/);
});

// The summary printed after the path is what Claude reads instead of the page: the same numbers, as Markdown.
const asText = { serializers: [(s) => s] }; // snapshot the Markdown as is, not as an escaped JSON string
test('summary of a live session with a recorded first request', (t) => {
  t.assert.snapshot(runFull(['--history', 'none'], { sessionId: 'fixture-request' }).summary, asText);
});

test('summary with history: never-fired skills and never-called servers', (t) => {
  t.assert.snapshot(runFull([join(fixtures, 'context-interactive.md'), '--history', 'all']).summary, asText);
});

test('summary carries every category and the start-split warnings', () => {
  const { data, summary } = runFull(['--history', 'none'], { sessionId: 'fixture-request-drift' });
  for (const n of data.nodes) assert.match(summary, new RegExp('^- ' + n.name.replace(/[()]/g, '\\$&') + ': ', 'm'));
  assert.match(summary, /^## Check the start split$/m);
  assert.match(summary, /no "Skills" section/);
});
