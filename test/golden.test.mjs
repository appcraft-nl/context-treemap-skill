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

// `claudeOutput`: a fixture the stub `claude` prints instead of failing, standing in for `claude -p /context`.
function run(args, { sessionId, claudeOutput } = {}) {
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
      HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      ...(sessionId && { CLAUDE_CODE_SESSION_ID: sessionId }),
    };
    const stdout = execFileSync(process.execPath, [script, ...args, '-o', out, '--no-open'], { cwd: tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(stdout.trim(), out);
    const m = readFileSync(out, 'utf8').match(/^const DATA = (.*);$/m);
    assert.ok(m, 'page has no DATA line');
    return JSON.parse(m[1]);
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

test('live session with --fresh takes the categories from `claude -p /context`', (t) => {
  // The session's own /context output is ignored, so no loaded tool is taken out of MCP tools.
  t.assert.snapshot(run(['--history', 'none', '--fresh'], { sessionId: 'fixture-exact', claudeOutput: join(fixtures, 'context-print.md') }));
});

test('a live session without a /context output never runs claude', () => {
  // fixture-older has no "## Context Usage" entry, so the script reaches for `claude -p /context` and hits the stub.
  assert.throws(() => run(['--history', 'none'], { sessionId: 'fixture-older' }), /stub claude must not run/);
});
