// Golden tests: run the script end to end on synthetic fixtures and snapshot the page model it embeds.
// Update the snapshots after an intended change with: node --test --test-update-snapshots
//
// The script runs in a sealed environment: HOME is a copy of test/fixtures/home, the environment is built from scratch
// (so a CLAUDE_CODE_SESSION_ID from the calling session can't leak in), and a stub `claude` comes first on PATH and
// fails, so the test can never fall back to `claude -p /context` and read the real setup.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { page } from '../scripts/lib/page.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'context-treemap.mjs');
const fixtures = join(here, 'fixtures');
// The fixture home with the user skills of test/fixtures/skills installed. They live outside a .claude/skills folder
// in the repo, or Claude Code would load them as real skills in every session here.
const home = mkdtempSync(join(tmpdir(), 'ctx-treemap-home-'));
cpSync(join(fixtures, 'home'), home, { recursive: true });
cpSync(join(fixtures, 'skills'), join(home, '.claude', 'skills'), { recursive: true });
after(() => rmSync(home, { recursive: true, force: true }));

// `home`: the HOME to run in (default: the fixture home). `cwd`: the directory to run in (default: a scratch one).
// `claudeOutput`: a fixture the stub `claude` prints instead of failing, standing in for `claude -p /context`.
// `env`: extra environment variables. Paths under HOME read back as `<home>`, so snapshots don't depend on the checkout.
// Returns the page model the HTML embeds; `runFull` also returns the summary printed after the path.
// Runs are deterministic and callers only read the result, so each distinct run happens once.
const run = (...a) => runFull(...a).data;
const section = (data, title) => data.sidebar.find((s) => s.title === title); // a sidebar section of a page model
const runs = new Map();
function runFull(args, opts = {}) {
  const key = JSON.stringify([args, opts]);
  if (!runs.has(key)) runs.set(key, runOnce(args, opts));
  return runs.get(key);
}
function runOnce(args, { sessionId, claudeOutput, home: homeDir = home, cwd, env: extraEnv } = {}) {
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
      ...extraEnv,
    };
    const stdout = execFileSync(process.execPath, [script, ...args, '-o', out, '--no-open'], { cwd: cwd ?? tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const [path, ...rest] = stdout.split('\n');
    assert.equal(path, out);
    const m = readFileSync(out, 'utf8').match(/^let DATA = (.*);$/m);
    assert.ok(m, 'page has no DATA line');
    return { data: JSON.parse(m[1].replaceAll(JSON.stringify(homeDir).slice(1, -1), '<home>')), summary: rest.join('\n').trim() };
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
  assert.match(data.asOf, /^exact, last reply at /);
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
  assert.equal(data.header.at(-1), 'Claude Code 2.1.341');
  assert.match(data.headerNotes[data.header.at(-1)], /first request it sent/, 'the header item explains itself on hover');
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
  assert.equal(verified, '2.1.341');
  assert.doesNotMatch(warnings, /this session is/);
});

// Run on a copy of the fixture transcript `sessionId` that `edit` (text -> text) changed, in a home of its own.
// `opts` go to run, e.g. a `cwd`.
// `extra`: more transcripts to put in the project folder, by file name.
const runEdited = (...a) => runEditedFull(...a).data;
function runEditedFull(sessionId, edit, { args = ['--history', 'none'], extra = {}, ...opts } = {}) {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ctx-treemap-home-'));
  try {
    const dir = join(tmpHome, '.claude', 'projects', '-fixture-project');
    mkdirSync(dir, { recursive: true });
    const src = readFileSync(join(home, '.claude', 'projects', '-fixture-project', sessionId + '.jsonl'), 'utf8');
    writeFileSync(join(dir, sessionId + '.jsonl'), edit(src));
    for (const [name, text] of Object.entries(extra)) writeFileSync(join(dir, name), text);
    return runFull(args, { sessionId, home: tmpHome, ...opts });
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

// fixture-request as when Claude Code sends the listings after the first reply (seen in 2.1.341, in a session that
// opened on a background task's notification): the MCP server instructions and the skills listing leave the first
// request's system message and arrive as attachments before the fifth reply, with a tool that became available.
function lateListings(src) {
  const lines = src.trim().split('\n').map((l) => JSON.parse(l));
  const blob = lines.find((o) => o.type === 'api-request-blob' && o.message.role === 'system');
  const block = blob.message.content.find((b) => b.type === 'text');
  const text = block.text.split('\n');
  const from = text.indexOf('# MCP Server Instructions'), skills = text.findIndex((l) => l.startsWith('The following skills'));
  const to = text.findIndex((l) => l.startsWith('While auto mode'));
  const acme = text.slice(text.indexOf('## acme'), skills).join('\n').trim(), listing = text.slice(skills + 1, to).join('\n').trim();
  block.text = [...text.slice(0, from), ...text.slice(to)].join('\n');
  const at = lines.findIndex((o) => o.message?.content === 'Thanks. Now list my notes.');
  const attachment = (a) => ({ sessionId: 'fixture-request', type: 'attachment', timestamp: '2026-01-15T09:02:30.000Z', attachment: a });
  const guide = { name: 'mcp__docs__guide', description: 'Explains the docs.', input_schema: { type: 'object' } };
  lines.splice(at, 0,
    attachment({ type: 'mcp_instructions_delta', addedNames: ['acme'], addedBlocks: [acme], removedNames: [] }),
    attachment({ type: 'skill_listing', content: listing, contentWithoutServedSkills: listing, isInitial: true, names: ['demo-skill', 'pdf-tools'] }),
    attachment({ type: 'deferred_tools_delta', addedNames: [], addedLines: [], surfacedNames: [guide.name], surfacedDefinitions: [{ name: guide.name, definition: guide }] }));
  return lines.map((o) => JSON.stringify(o)).join('\n') + '\n';
}

test('listings sent after the first reply get their own categories, out of Messages', () => {
  const data = runEdited('fixture-request', lateListings);
  const before = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const node = (d, name) => d.nodes.find((n) => n.name === name);
  assert.ok(!data.sidebar.some((s) => s.title === 'Check the start split'), 'no warning: the sections were sent, just later');
  // Per skill and per server, with their details, as when the first request carries them.
  const skills = node(data, 'Skills');
  assert.deepEqual(skills.children.filter((c) => c.ref).map((c) => c.ref), ['skill:demo-skill', 'skill:pdf-tools']);
  assert.match(skills.note, /sent after the first reply/);
  assert.match(data.details['skill:demo-skill'].listing, /^A demo skill\./);
  const instr = node(data, 'MCP server instructions');
  assert.deepEqual(instr.children.map((c) => c.ref), ['server:acme']);
  assert.match(data.details['server:acme'].instructions, /^Use acme search before fetch\./);
  // A tool that became available joins the tools loaded this session.
  const loaded = node(data, 'Tools loaded this session').children.flatMap((g) => g.children.map((c) => c.full));
  assert.ok(loaded.includes('mcp__docs__guide'), loaded.join(', '));
  // The value comes out of Messages; the window still adds up to the last reply's exact context.
  const reminders = (d) => node(d, 'Messages').children.find((c) => c.name === 'System reminders & attachments').value;
  assert.ok(reminders(data) <= reminders(before), 'listings left in Messages');
  const used = data.nodes.filter((n) => !n.deferred && !n.empty).reduce((s, n) => s + n.value, 0);
  assert.ok(Math.abs(used - 30030) <= data.nodes.length, 'window adds up to ' + used);
});

test('without the start split, listings sent later stay in Messages', () => {
  // The same session without its request records: /context's categories, and the attachments under Messages.
  const data = runEdited('fixture-request', (src) => lateListings(src).split('\n').filter((l) => !l.includes('"type":"api-request')).join('\n'));
  assert.ok(!data.nodes.some((n) => n.name === 'MCP server instructions' && n.children));
  const reminders = data.nodes.find((n) => n.name === 'Messages').children.find((c) => c.name === 'System reminders & attachments');
  assert.ok(reminders.value > 0);
});

test('a warning names the session version when it differs from the last verified one', () => {
  // A copy of the drift fixture whose request comes from a newer Claude Code.
  const data = runEdited('fixture-request-drift', (src) => src.replaceAll('"version":"2.1.341"', '"version":"9.9.9"'));
  const warnings = data.sidebar.filter((s) => s.title === 'Check the start split').map((s) => s.note).join(' ');
  assert.match(warnings, /last verified on Claude Code 2\.1\.341; this session is 9\.9\.9/);
});

// Details: what the page shows when a tile or row is clicked, keyed by tool:, server: and skill: ids.
test('details carry the first request\'s tool schemas, deferred tool lines and server instructions', () => {
  const { details } = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const bash = details['tool:Bash'];
  assert.equal(bash.server, 'built-in');
  assert.match(bash.description, /^Runs a shell command\./);
  assert.deepEqual(bash.schema, { type: 'object', properties: { command: { type: 'string' } } });
  assert.ok(bash.tokens > 2000, 'size of the whole definition');
  assert.equal(details['tool:mcp__acme__fetch'].server, 'acme');
  // Deferred tools: only their line in the deferred list is in context.
  assert.deepEqual(details['tool:CronCreate'], { kind: 'tool', name: 'CronCreate', server: 'built-in', deferred: true, description: 'Schedules a prompt.' });
  assert.deepEqual(details['tool:mcp__widgets__render'], { kind: 'tool', name: 'mcp__widgets__render', server: 'widgets', deferred: true });
  const acme = details['server:acme'];
  assert.match(acme.instructions, /^Use acme search before fetch\./);
  assert.ok(acme.tokens > 0);
  assert.deepEqual(acme.tools, ['mcp__acme__fetch', 'mcp__acme__export']);
});

// A tool ToolSearch loaded is in context: Claude Code records its definition in a deferred_tools_record attachment.
test('a loaded tool shows the definition Claude Code recorded, or says it was loaded', () => {
  const key = 'tool:mcp__acme__search';
  const def = { name: 'mcp__acme__search', description: 'Searches the acme docs.', input_schema: { type: 'object', properties: { q: { type: 'string' } } } };
  const record = JSON.stringify({ sessionId: 'fixture-request', type: 'attachment', timestamp: '2026-01-15T09:01:04.000Z', attachment: { type: 'deferred_tools_record', entries: [def] } });
  const withDeferredLine = (src) => src.replaceAll('\\nmcp__widgets__render', '\\nmcp__acme__search\\nmcp__widgets__render');
  const recorded = runEdited('fixture-request', (src) => withDeferredLine(src) + record + '\n').details[key];
  assert.equal(recorded.description, def.description);
  assert.deepEqual(recorded.schema, def.input_schema);
  assert.ok(recorded.loaded && !recorded.deferred && recorded.tokens > 0, JSON.stringify(recorded));
  const unrecorded = runEdited('fixture-request', withDeferredLine).details[key];
  assert.ok(unrecorded.loaded && unrecorded.deferred, JSON.stringify(unrecorded));
});

test('loaded tools leave the deferred schema tiles', () => {
  const data = run(['--history', 'none', '--fresh'], { sessionId: 'fixture-request', claudeOutput: join(fixtures, 'context-print.md') });
  const refs = (n) => (n.children ? n.children.flatMap(refs) : [n.full ?? n.name]);
  const loaded = data.nodes.find((n) => n.name === 'Tools loaded this session');
  const deferred = data.nodes.find((n) => n.name === 'MCP tools (deferred)');
  assert.ok(refs(loaded).includes('mcp__acme__search'), refs(loaded).join(', '));
  assert.ok(!refs(deferred).includes('mcp__acme__search'), refs(deferred).join(', '));
  // The other tiles keep their size: the loaded tool takes only its own share of the category with it.
  const fetch = deferred.children.find((g) => g.name === 'acme').children.find((c) => c.name === 'fetch');
  assert.equal(fetch.value, 1648);
});

// `claude -p /context` can't say which MCP tools are loaded; the recorded first request and the tools loaded since can.
test('the sidebar splits MCP servers into loaded and deferred tools from the transcript', () => {
  const data = run(['--history', 'none', '--fresh'], { sessionId: 'fixture-request', claudeOutput: join(fixtures, 'context-print.md') });
  const rowsOf = (title) => section(data, title)?.rows.map((r) => r.name + ': ' + r.value);
  // Sent in full by the first request (fetch, create_note) or loaded by ToolSearch since (search), sized by /context.
  assert.deepEqual(rowsOf('Loaded MCP tools by server'), ['acme · 2 tools: 1700', 'claude.ai › Notes · 1 tools: 900']);
  assert.deepEqual(rowsOf('Heaviest loaded MCP tools'), ['search (acme): 1100', 'create_note (Notes): 900', 'fetch (acme): 600']);
  // Deferred stubs in the first request, and list_notes, which the request doesn't name, as /context guesses.
  assert.deepEqual(rowsOf('Deferred MCP servers'), ['acme · 1 tools: 2400', 'widgets · 1 tools: 1300', 'ledger · 1 tools: 700', 'claude.ai › Notes · 1 tools: 500']);
  assert.deepEqual(rowsOf('Heaviest deferred MCP tools'), ['export (acme): 2400', 'render (widgets): 1300', 'balance (ledger): 700', 'list_notes (Notes): 500']);
  assert.equal(rowsOf('MCP tool schemas by server'), undefined);
});

test('the sidebar lists categories outside the context apart, a deferred one sized as if loaded', () => {
  const { data, summary } = runFull([join(fixtures, 'context-interactive.md'), '--history', 'none']);
  const inside = section(data, 'Categories').rows.map((r) => r.name), outside = section(data, 'Not in context');
  assert.ok(inside.includes('Messages') && !inside.some((n) => /\(deferred\)|Free space|Autocompact/.test(n)), inside.join(', '));
  assert.ok(outside.off, 'not marked as outside the context');
  assert.ok(outside.rows.some((r) => r.name === 'Free space'), JSON.stringify(outside.rows));
  const deferred = outside.rows.find((r) => /\(deferred\)/.test(r.name));
  assert.equal(deferred.ifLoaded, true);
  assert.match(summary, /## Not in context\n.*\n(- .*\n)*- MCP tools \(deferred\): \S+ if loaded/);
});

test('a never-called server with deferred tools /context does not list gives no full size it cannot know', () => {
  // studio is in the deferred list only: /context didn't connect to it, so its schemas were never sized.
  const data = runEdited('fixture-request', (src) => src.replaceAll('\\nmcp__widgets__render', '\\nmcp__studio__publish\\nmcp__widgets__render'),
    { args: ['--history', 'all', '--fresh'], claudeOutput: join(fixtures, 'context-print.md') });
  const studio = section(data, 'Unused MCP servers')?.rows.find((r) => r.name.startsWith('studio'));
  assert.ok(studio, JSON.stringify(data.sidebar.map((s) => s.title)));
  assert.ok(!/\b0 if all tools were loaded/.test(studio.title), studio.title);
  assert.match(studio.title, /unknown/);
});

test('a server /context does not list still shows with the tools the first request sent', () => {
  // The request sends a tool of a server that `claude -p /context` didn't connect to: sized from its definition.
  const { data, summary } = runEditedFull('fixture-request', (src) => src.replaceAll('"name":"mcp__acme__fetch"', '"name":"mcp__studio__publish"'),
    { args: ['--history', 'none', '--fresh'], claudeOutput: join(fixtures, 'context-print.md') });
  const loaded = section(data, 'Loaded MCP tools by server').rows;
  const studio = loaded.find((r) => r.name === 'studio · 1 tools');
  assert.ok(studio && studio.value > 0, JSON.stringify(loaded));
  // Its size is an estimate, marked as one, and corrected by how /context's sizes compare with the estimate for the
  // tools it did size: here create_note, the one other tool the request sent in full.
  assert.equal(studio.estimatedTools, 1);
  const heaviest = section(data, 'Heaviest loaded MCP tools').rows;
  const tool = heaviest.find((r) => r.ref === 'tool:mcp__studio__publish');
  const note = heaviest.find((r) => r.title === 'mcp__claude_ai_Notes__create_note');
  const ratio = note.value / data.details['tool:mcp__claude_ai_Notes__create_note'].tokens;
  assert.notEqual(ratio, 1);
  assert.equal(tool.value, Math.round(data.details['tool:mcp__studio__publish'].tokens * ratio));
  assert.equal(tool.estimatedTools, 1);
  // The page and the summary mark it in one place each.
  assert.match(summary, /- studio · 1 tools: ≈\S+ \(studio: estimated, because \/context did not list this server\)/);
});

test('a deferred tool /context does not list has no size, rather than a size of 0', () => {
  // studio is in the deferred list only: /context didn't connect to it, so its schema was never sized.
  const { data, summary } = runEditedFull('fixture-request', (src) => src.replaceAll('\\nmcp__widgets__render', '\\nmcp__studio__publish\\nmcp__widgets__render'),
    { args: ['--history', 'none', '--fresh'], claudeOutput: join(fixtures, 'context-print.md') });
  const heaviest = section(data, 'Heaviest deferred MCP tools').rows;
  assert.ok(!heaviest.some((r) => r.ref === 'tool:mcp__studio__publish'), JSON.stringify(heaviest));
  const studio = section(data, 'Deferred MCP servers').rows.find((r) => r.name.startsWith('studio'));
  assert.equal(studio.name, 'studio · 1 tools');
  assert.equal(studio.unsized, 1);
  assert.match(summary, /- studio · 1 tools: unknown \(studio: size unknown, because \/context did not list this server\)/);
});

test('MCP server instructions get one tile per server, and server groups point at their details', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const instr = data.nodes.find((n) => n.name === 'MCP server instructions');
  const acme = instr.children.find((c) => c.name === 'acme');
  assert.equal(acme.ref, 'server:acme');
  assert.equal(instr.children.reduce((s, c) => s + c.value, 0), instr.value);
  const tools = data.nodes.find((n) => n.name === 'Tool schemas at start');
  assert.equal(tools.children.find((g) => g.name === 'acme').ref, 'server:acme');
  assert.equal(tools.children.find((g) => g.name === 'built-in').ref, undefined);
  // Every ref on a tile or row names a details entry or a known kind; rows of tools and servers carry one.
  const refs = [];
  (function walk(ns) { for (const n of ns) { if (n.ref) refs.push(n.ref); if (n.children) walk(n.children); } })(data.nodes);
  for (const s of data.sidebar) for (const r of s.rows) if (r.ref) refs.push(r.ref);
  assert.ok(refs.every((r) => /^(tool|server|skill):./.test(r)), refs.join(', '));
  const rowRefs = data.sidebar.flatMap((s) => s.rows.map((r) => r.ref)).filter(Boolean);
  assert.ok(rowRefs.some((r) => r in data.details), 'no sidebar row opens details');
});

test('server display names in the instructions map to their tool-name prefix', () => {
  const { details } = runEdited('fixture-request', (src) => src.replace('## acme\\n', '## claude.ai Notes\\nUse notes sparingly.\\n\\n## acme\\n'));
  const notes = details['server:claude_ai_Notes'];
  assert.equal(notes.name, 'claude.ai Notes');
  assert.equal(notes.instructions, 'Use notes sparingly.');
  assert.deepEqual(notes.tools, ['mcp__claude_ai_Notes__create_note']);
});

test('a server with instructions but no tools gets a tile and details of its own', () => {
  // Claude Code records the servers whose instructions it sends; notes-server has no tools at all.
  const delta = JSON.stringify({ sessionId: 'fixture-request', type: 'attachment', timestamp: '2026-01-15T09:00:00.000Z',
    attachment: { type: 'mcp_instructions_delta', addedNames: ['acme', 'notes-server'], addedBlocks: [] } });
  const data = runEdited('fixture-request', (src) => {
    const lines = src.replace('Use acme search before fetch.\\n\\nThe following skills', 'Use acme search before fetch.\\n\\n## notes-server\\nTake notes.\\n\\nThe following skills')
      .trim().split('\n');
    lines.splice(10, 0, delta);
    return lines.join('\n') + '\n';
  });
  const instr = data.nodes.find((n) => n.name === 'MCP server instructions');
  assert.deepEqual(instr.children.map((c) => c.name), ['section heading', 'acme', 'notes-server']);
  assert.equal(data.details['server:notes-server'].instructions, 'Take notes.');
  assert.doesNotMatch(data.details['server:acme'].instructions, /notes-server|Take notes/);
});

test('tools surfaced during the session have their definitions in the details', () => {
  const delta = (name, description) => JSON.stringify({ sessionId: 'fixture-request', type: 'attachment', timestamp: '2026-01-15T09:01:00.000Z',
    attachment: { type: 'deferred_tools_delta', addedNames: [], addedLines: [], surfacedNames: [name],
      surfacedDefinitions: [{ name, listing: 'abc', definition: { name, description, input_schema: { type: 'object', properties: { q: { type: 'string' } } } } }] } });
  const { details } = runEdited('fixture-request', (src) => {
    const lines = src.trim().split('\n');
    lines.splice(1, 0, delta('mcp__old__gone', 'Before the compaction, so no longer in context.'));
    lines.push(delta('mcp__docs__guide', 'Explains the docs.'), delta('Bash', 'Not the definition the first request sent.'));
    return lines.join('\n') + '\n';
  });
  const guide = details['tool:mcp__docs__guide'];
  assert.equal(guide.server, 'docs');
  assert.equal(guide.surfaced, true);
  assert.equal(guide.description, 'Explains the docs.');
  assert.deepEqual(guide.schema, { type: 'object', properties: { q: { type: 'string' } } });
  assert.ok(guide.tokens > 0);
  assert.deepEqual(details['server:docs'].tools, ['mcp__docs__guide']);
  assert.match(details['tool:Bash'].description, /^Runs a shell command\./, 'the first request\'s definition wins');
  assert.equal(details['tool:mcp__old__gone'], undefined);
});

test('the summary leaves details out', () => {
  const { summary } = runFull(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.doesNotMatch(summary, /Runs a shell command|Use acme search/);
});

test('without a recorded first request only skill folders have details', () => {
  assert.deepEqual(Object.keys(run([join(fixtures, 'context-interactive.md'), '--history', 'none']).details), ['skill:demo-skill']);
});

// A copy of the fixture home with a plugin installed for the user: plugin-x, whose lint skill sits in its install path.
function homeWithPlugin() {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ctx-treemap-home-'));
  cpSync(home, tmpHome, { recursive: true });
  const installPath = join(tmpHome, '.claude', 'plugins', 'cache', 'mkt', 'plugin-x', '1.0.0');
  mkdirSync(join(installPath, 'skills', 'lint'), { recursive: true });
  writeFileSync(join(installPath, 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: "Lints the project."\n---\nRun the linter.\n');
  writeFileSync(join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'plugin-x@mkt': [{ scope: 'project', projectPath: '/somewhere/else', installPath: join(installPath, 'missing') }, { scope: 'user', installPath }],
  } }));
  return tmpHome;
}

test('skill details join the listing line with the local skill folder', () => {
  const { details } = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const demo = details['skill:demo-skill'];
  assert.match(demo.listing, /^A demo skill\./);
  assert.ok(demo.tokens > 0, 'listing line size');
  assert.equal(demo.source, 'User');
  assert.equal(demo.dir, '<home>/.claude/skills/demo-skill');
  assert.equal(demo.description, 'A demo skill that shows the details panel. Its description is longer than the listing.');
  assert.deepEqual(demo.frontmatter, { 'allowed-tools': 'Bash(ls:*), Read', 'argument-hint': '[path]' });
  assert.ok(demo.skillTokens > 20, 'SKILL.md size');
  assert.deepEqual(demo.files.map((f) => f.path).sort(), ['SKILL.md', 'references/notes.md']);
  // Listed but not on disk (a remote skill, or one the script can't find): the listing line only.
  assert.equal(details['skill:pdf-tools'].dir, undefined);
  assert.match(details['skill:pdf-tools'].listing, /^PDF tools\./);
});

test('the skills listing gets one tile per skill, pointing at its details', () => {
  const skills = run(['--history', 'none'], { sessionId: 'fixture-request' }).nodes.find((n) => n.name === 'Skills');
  assert.deepEqual(skills.children.filter((c) => c.ref).map((c) => [c.name, c.ref]), [['demo-skill', 'skill:demo-skill'], ['pdf-tools', 'skill:pdf-tools']]);
});

test('a listing line may name an alias and run over several lines', () => {
  const data = runEdited('fixture-request', (src) =>
    src.replace('\\n- pdf-tools: ', '\\nTRIGGER when a demo is asked for.\\nSKIP otherwise.\\n- pdf-tools (pdf): '));
  const leaves = data.nodes.find((n) => n.name === 'Skills').children;
  assert.deepEqual(leaves.map((c) => c.name), ['demo-skill', 'pdf-tools', 'section text']);
  assert.match(data.details['skill:demo-skill'].listing, /A demo skill\.\nTRIGGER when a demo is asked for\.\nSKIP otherwise\.$/);
  assert.equal(data.details['skill:pdf-tools'].alias, 'pdf');
});

// A scratch project directory with `skills` ({ '<dir>/.claude/skills/<name>': description }) on disk; `fn` gets its path.
function withProject(skills, fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'ctx-treemap-cwd-'));
  try {
    for (const [dir, description] of Object.entries(skills)) {
      mkdirSync(join(cwd, dir), { recursive: true });
      writeFileSync(join(cwd, dir, 'SKILL.md'), '---\nname: x\ndescription: ' + description + '\n---\n');
    }
    return fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('a personal skill wins over a project skill of the same name, as in Claude Code', () => {
  const demo = withProject({ '.claude/skills/demo-skill': 'The project copy.' }, (cwd) =>
    run(['--history', 'none'], { sessionId: 'fixture-request', cwd }).details['skill:demo-skill']);
  assert.equal(demo.source, 'User');
  assert.match(demo.description, /^A demo skill that shows/);
});

test('a skill of a subdirectory is found from the "(from …)" note of its listing line', () => {
  const details = withProject({ 'apps/web/.claude/skills/pdf-tools': 'Web PDF tools.' }, (cwd) => runEdited('fixture-request', (src) =>
    src.replace(/(\\n- pdf-tools: [^\\]*)/, '$1 (from apps/web/.claude/skills — applies when working on files under apps/web/)'), { cwd }).details);
  const pdf = details['skill:pdf-tools'];
  assert.equal(pdf.source, 'Project apps/web');
  assert.equal(pdf.description, 'Web PDF tools.');
  assert.doesNotMatch(pdf.listing, /\(from /);
});

test('a reworded skills listing falls back to the /context skills, per skill', () => {
  const data = runEdited('fixture-request', (src) => src.replaceAll(/\\n- (demo-skill|pdf-tools): /g, '\\n* $1 — '));
  const skills = data.nodes.find((n) => n.name === 'Skills');
  assert.ok(!skills.children.some((c) => c.name === 'section text'), 'collapsed into one block');
  assert.ok(skills.children.flatMap((g) => g.children ?? []).some((l) => l.name === 'demo-skill'));
});

test('Skill tool calls open the details of the listed skill they name', () => {
  // The listing names the skill with a plugin prefix; the call uses the bare name.
  const data = runEdited('fixture-request', (src) => src.replace('\\n- demo-skill: ', '\\n- kit:demo-skill: '));
  const calls = data.nodes.find((n) => n.name === 'Messages').children.find((c) => c.name === 'Tool calls');
  const leaf = calls.children.flatMap((g) => g.children).find((l) => l.full === 'Skill › demo-skill');
  assert.equal(leaf.ref, 'skill:kit:demo-skill');
});

test('a saved /context dump finds skill folders by name, and skill groups are no servers', () => {
  const tmpHome = homeWithPlugin();
  try {
    const data = run([join(fixtures, 'context-interactive.md'), '--history', 'all'], { home: tmpHome });
    const lint = data.details['skill:plugin-x:lint'];
    assert.equal(lint.dir, '<home>/.claude/plugins/cache/mkt/plugin-x/1.0.0/skills/lint');
    assert.equal(lint.source, 'Plugin plugin-x');
    assert.equal(lint.description, 'Lints the project.');
    assert.equal(data.details['skill:demo-skill'].source, 'User');
    assert.equal(data.details['skill:idle-skill'], undefined, 'nothing to show for a skill without listing or folder');
    const groups = data.nodes.find((n) => n.name === 'Skills').children;
    assert.ok(groups.every((g) => g.ref === undefined), 'skill sources are not MCP servers');
    const leaves = groups.flatMap((g) => g.children);
    assert.equal(leaves.find((l) => l.name === 'plugin-x:lint').ref, 'skill:plugin-x:lint');
    assert.equal(leaves.find((l) => l.name === 'idle-skill').ref, undefined);
    const rows = data.sidebar.flatMap((s) => s.rows);
    assert.ok(rows.some((r) => r.ref === 'skill:demo-skill'), 'skill rows open their details');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('the editor for skill links comes from --editor, else $VISUAL or $EDITOR', () => {
  const editor = (args, env) => run([join(fixtures, 'context-interactive.md'), '--history', 'none', ...args], { env }).editor;
  assert.equal(editor([], {}), null);
  assert.equal(editor([], { EDITOR: 'vim' }), null);
  assert.equal(editor([], { EDITOR: '/usr/local/bin/code --wait' }), 'vscode');
  assert.equal(editor([], { VISUAL: 'cursor -w', EDITOR: 'code' }), 'cursor');
  assert.equal(editor(['--editor', 'zed'], { EDITOR: 'code' }), 'zed');
  assert.equal(editor(['--editor', 'vscode-insiders'], {}), 'vscode-insiders');
  assert.equal(editor(['--editor', 'none'], { EDITOR: 'code' }), null);
  assert.throws(() => editor(['--editor', 'notepad'], {}), /--editor must be one of vscode, vscode-insiders, vscodium, cursor, windsurf, zed, or none/);
  assert.throws(() => editor(['--editor'], { EDITOR: 'code' }), /--editor needs a value/);
});

test('--stop works whatever --editor says', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-stop-'));
  try {
    const out = execFileSync(process.execPath, [script, '--stop', '--editor', 'notepad'], {
      cwd: tmp, env: { PATH: dirname(process.execPath), HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /No live treemap is running/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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

test('the sidebar lists the session\'s subagents with their context, and the page model names them', () => {
  const { data, summary } = runFull(['--history', 'none'], { sessionId: 'fixture-request' });
  const rows = section(data, 'Subagents').rows;
  // Its status and effort show in the row itself, not only on hover.
  // A nested agent follows the agent that started it, marked ↳.
  assert.deepEqual(rows.map((r) => [r.name, r.value, r.agent]), [['✓ lint-review · low · Review lint setup', 12540, 'a1'],
    ['↳ ✓ general-purpose · Reply nested', 8005, 'a2']]);
  assert.match(rows[0].title, /^lint-review: finished, low effort, 6% of the window · general-purpose$/);
  assert.match(rows[1].title, /^general-purpose: finished, 4% of the window · started by lint-review$/);
  // Each with its model and effort; the main session too, its effort from its latest reply (not a subagent's).
  assert.deepEqual(data.agents, [
    { id: 'a1', name: 'lint-review', description: 'Review lint setup', finished: true, model: 'fixture-model', effort: 'low', parent: null, depth: 1, usage: '13k (6%)' },
    { id: 'a2', name: 'general-purpose', description: 'Reply nested', finished: true, model: 'fixture-model', effort: null, parent: 'a1', depth: 2, usage: '8.0k (4%)' },
  ]);
  assert.deepEqual(data.main, { model: 'fixture-model', effort: 'high', usage: '30k (15%)' });
  assert.equal(data.agent, null);
  assert.match(summary, /^## Subagents\n.*\n- ✓ lint-review · low · Review lint setup: 13k \(lint-review: finished, low effort/m);
  assert.equal(section(run(['--history', 'none'], { sessionId: 'fixture-exact' }), 'Subagents'), undefined, 'none without subagents');
});

test('summary carries every category and the start-split warnings', () => {
  const { data, summary } = runFull(['--history', 'none'], { sessionId: 'fixture-request-drift' });
  for (const n of data.nodes) assert.match(summary, new RegExp('^- ' + n.name.replace(/[()]/g, '\\$&') + ': ', 'm'));
  assert.match(summary, /^## Check the start split$/m);
  assert.match(summary, /no "Skills" section/);
});

// Only the live server follows /clear: a static run with the old session's ID shows that session, with no drift notes.
test('a static run after /clear shows the session it names', () => {
  const data = runEdited('fixture-exact', (src) => src, {
    args: ['--history', 'none', '--static'],
    extra: { 'fixture-cleared.jsonl': JSON.stringify({ type: 'derived-from', v: 1, sessionId: 'fixture-cleared',
      sessions: [{ type: 'claude_code_session', id: 'fixture-exact', via: 'clear' }] }) + '\n' },
  });
  assert.match(data.usage, /^30k \//);
  assert.ok(!data.header.some((h) => /\/clear|newer \/context|model changed/.test(h)), data.header.join(' | '));
});

// The picker names the model of the latest reply: /model can change it after /context ran, and with it the window.
test('a model switch after /context shows in the picker and the header', () => {
  // `models`: the model each main-chain reply records, in order; the sidechain reply and <synthetic> ones don't count.
  const withModels = (...models) => runEdited('fixture-exact', (src) => src.trim().split('\n').map((l) => {
    const o = JSON.parse(l);
    if (o.type === 'assistant') o.message.model = o.isSidechain ? 'claude-haiku-5-5' : models.shift() ?? '<synthetic>';
    return JSON.stringify(o);
  }).join('\n') + '\n');
  const same = withModels(...Array(5).fill('fixture-model'));
  assert.equal(same.main.model, 'fixture-model');
  assert.ok(!same.header.some((h) => /model changed/.test(h)));

  const switched = withModels('fixture-model', 'fixture-model', 'other-model', 'other-model');
  assert.equal(switched.main.model, 'other-model');
  assert.ok(!switched.header.includes('other-model'), 'the model is in the picker, not the header');
  assert.match(switched.header.at(-1), /^model changed since \/context \(was fixture-model\): the window size may differ/);
});

// The page's scripts run as it loads: they draw, read the URL and connect. Run them on a stand-in browser, where every
// element, the canvas and the event stream accept whatever the page asks of them, so an error in that start (a script
// that reads another's state before it exists, say) fails here and not only in a browser. Not how the page looks.
// Each stand-in is callable and keeps what the page sets on it; read as a number or string it is 0.
const standIn = () => {
  const own = new Map();
  return new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === 'then' ? undefined
      : own.has(k) ? own.get(k) : (own.set(k, standIn()), own.get(k))),
    set: (_, k, v) => (own.set(k, v), true),
    apply: () => standIn(),
    construct: () => standIn(),
  });
};
/**
 * Loads a page model's page at `hash`, live or static. Returns what its start and the callbacks it queued threw, its
 * location, the elements it asked for by id, its event streams, each with a send(model) that delivers a message, and
 * fire(type) for window events.
 */
// `fetch`: answers the page's requests (url -> JSON); every IntersectionObserver is in `observers`.
function loadPage(data, { live, hash = '', fetch = () => Promise.reject(new Error('offline')) }) {
  const script = page(data, live ? 'test-build' : null).match(/<script>\n([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'page has no inline script');
  const queued = [], errors = [], queue = (f) => (queued.push(f), queued.length), run = (f) => { try { f(); } catch (e) { errors.push(e); } };
  const listeners = {}, elements = new Map(), streams = [], observers = [], fetched = [], location = { hash, reload() {}, replace(h) { this.hash = h; } };
  const document = standIn();
  document.getElementById = (id) => elements.get(id) ?? (elements.set(id, standIn()), elements.get(id));
  document.getElementById('tfind').value = ''; // a text box starts empty
  function EventSource(url) {
    const s = standIn();
    s.url = url;
    s.send = (model) => { run(() => s.onmessage({ data: JSON.stringify({ ...model, details: undefined }) })); for (const f of queued.splice(0)) run(f); };
    streams.push(s);
    return s;
  }
  function IntersectionObserver(callback) { const o = { callback, observed: [], observe: (el) => o.observed.push(el), unobserve: (el) => o.observed.splice(o.observed.indexOf(el), 1), disconnect() {} }; observers.push(o); return o; }
  const fetchJson = (url) => { fetched.push(url); return Promise.resolve(fetch(url)).then((body) => ({ ok: body != null, json: async () => body })); };
  const g = { document, localStorage: standIn(), navigator: standIn(), EventSource, IntersectionObserver, fetch: fetchJson,
    location, devicePixelRatio: 1, addEventListener: (type, f) => (listeners[type] ??= []).push(f), URLSearchParams, structuredClone, Event: standIn(),
    setTimeout: queue, clearTimeout() {}, requestAnimationFrame: queue, cancelAnimationFrame() {}, console };
  g.window = g;
  run(() => runInNewContext(script, g, { filename: 'page.js' }));
  for (const f of queued.splice(0)) run(f);
  // fire(type, event): the page's window listeners for an event, such as hashchange.
  const fire = (type, event = {}) => { for (const f of listeners[type] ?? []) run(() => f(event)); for (const f of queued.splice(0)) run(f); };
  return { errors, location, el: (id) => elements.get(id), streams, observers, fetched, fire };
}

test('the page starts without errors: static, live, and live on a nested subagent', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  assert.ok(data.agents.some((a) => a.depth > 1), 'the fixture has a nested agent');
  for (const [live, hash] of [[false, ''], [true, ''], [true, '#agent=a2'], [true, '#path=Messages']])
    assert.deepEqual(loadPage(data, { live, hash }).errors.map(String), [], (live ? 'live' : 'static') + ' page at "' + hash + '"');
});

// Every subagent is the session's: the picker lists each one under main, a nested one under the agent that started it.
// Each names its task after its name, as Claude Code's agent switcher does.
test('the picker indents every subagent under main', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  const labels = [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1].split(' · ')[0]);
  assert.deepEqual(labels, ['main', '\u00a0\u00a0↳ lint-review — Review lint setup', '\u00a0\u00a0\u00a0\u00a0↳ general-purpose — Reply nested']);
});

// Earlier sessions sit in a group of their own below main, each named by date and first prompt, with its agents under it.
const earlier = { id: 's-old', time: '2026-01-10T09:30:00.000Z', prompt: 'Fix the login bug', size: 120000,
  agents: [{ id: 'b1', name: 'helper', description: 'Help out', finished: true, parent: null, depth: 1 }] };
test('the picker lists earlier sessions apart from main, with their subagents', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const html = String(loadPage(data, { live: true }).el('agent').innerHTML);
  const [current, group] = html.split('<optgroup label="Earlier sessions">');
  assert.ok(group, 'no group for earlier sessions: ' + html);
  assert.equal([...current.matchAll(/<option/g)].length, 3, 'main and its two agents come first');
  const labels = [...group.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1].replace(/&amp;/g, '&'), m[2]]);
  assert.equal(labels.length, 2);
  assert.equal(labels[0][0], 'session=s-old');
  assert.match(labels[0][1], /Jan.*10.* — Fix the login bug$/);
  assert.deepEqual(labels[1], ['session=s-old&agent=b1', '\u00a0\u00a0↳ helper — Help out']);
});

// Picking an option opens the view its value names: an earlier session, one of its agents, or main.
test('picking an earlier session or its agent opens that view', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const p = loadPage(data, { live: true }), pick = (value) => { p.el('agent').onchange({ target: { value } }); return p.location.hash; };
  assert.equal(pick('session=s-old'), '#session=s-old');
  assert.equal(pick('session=s-old&agent=b1'), '#session=s-old&agent=b1');
  assert.equal(pick('agent=a1'), '#agent=a1');
  assert.equal(pick(''), '#');
});

// A link into an earlier session's agent connects to that view and says, in the crumbs, which session it is.
test('a deep link into an earlier session\'s subagent opens it', () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const hash = '#' + new URLSearchParams({ session: 's-old', agent: 'b1', path: 'Messages' });
  const p = loadPage(data, { live: true, hash });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.streams.at(-1).url, '/events?session=s-old&agent=b1');
  p.streams.at(-1).send({ ...data, session: 's-old', agent: 'b1' });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.location.hash, hash);
});

// A link to a subagent's zoom level opens there once the agent's model arrives, whatever the session's tree holds.
test('a deep link into a subagent keeps its zoom path until the agent\'s model arrives', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-request' });
  const agentModel = { ...structuredClone(data), agent: 'a1', nodes: [...data.nodes,
    { name: 'Only in agent', value: 100, children: [{ name: 'Deeper', value: 100, children: [{ name: 'leaf', value: 100 }] }] }] };
  const hash = '#' + new URLSearchParams({ agent: 'a1', path: 'Only in agent>Deeper' });
  const p = loadPage(data, { live: true, hash });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.streams.at(-1).url, '/events?agent=a1');
  p.streams.at(-1).send(agentModel);
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.location.hash, hash);
});

// A transcript row's summary, as the list draws it.
const summary = (el) => /<span class="t">([^<]*)/.exec(el.innerHTML)[1];

// The transcript dialog: opened by the hash, rows in order from /transcript, the last selected (the session still runs)
// and only its text fetched, and new rows appended when the live page gets a new model; the selection follows them
// while it is on the last row.
test('the transcript dialog loads rows in order, the selected one\'s text, and appends new ones', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const key = data.nodes.flatMap(function all(n) { return [n, ...(n.children ?? []).flatMap(all)]; }).find((n) => n.content)?.content;
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10, key }, { i: 1, at: 1, kind: 'reply', summary: 'Second', tokens: 20 }];
  let total = 2;
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'full text ' + q.get('entry') }] };
    const from = Number(q.get('from'));
    return { file: 'fixture-exact', version: 1, total, rows: rows.slice(from, total) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  p.el('tlist').insertBefore = (el) => inserted.push(el);
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.el('tdlg').hidden, false, 'opened by the hash');
  assert.deepEqual(inserted.map(summary), ['First', 'Second']);
  assert.match(inserted[0].innerHTML, /class="chip"/, 'a counted row has its tile\'s chip');
  assert.doesNotMatch(inserted[1].innerHTML, /class="chip"/);
  assert.deepEqual(p.fetched.filter((u) => u.includes('entry=')), ['/transcript?entry=1'], 'only the selected row\'s text: the last');
  assert.match(String(p.el('tview').innerHTML), /full text 1/);
  const press = async (k) => { p.fire('keydown', { key: k, target: {}, preventDefault() {} }); await settle(); };
  await press('ArrowUp');
  assert.match(String(p.el('tview').innerHTML), /full text 0/, 'the arrow keys move the selection');
  await press('ArrowDown');

  rows.push({ i: 2, at: 2, kind: 'call', summary: 'Third', tokens: 5, tool: 'Read' }); total = 3;
  p.streams.at(-1).send({ ...data, usage: 'changed' });
  await settle();
  assert.deepEqual(p.errors.map(String), []);
  assert.deepEqual(inserted.map(summary), ['First', 'Second', 'Third']);
  assert.match(String(p.el('tview').innerHTML), /full text 2/, 'on the last row, the selection follows a new one');
  assert.match(p.location.hash, /transcript=1/, 'a live update keeps the dialog in the hash');

  await press('ArrowUp');
  rows.push({ i: 3, at: 3, kind: 'reply', summary: 'Fourth', tokens: 5 }); total = 4;
  p.streams.at(-1).send({ ...data, usage: 'changed again' });
  await settle();
  assert.equal(inserted.length, 4);
  assert.match(String(p.el('tview').innerHTML), /full text 1/, 'elsewhere, it stays');
});

// A view that is done (an earlier session, or a subagent that finished) opens at its first row; one that still runs, at
// its last, even when its rows take more than one page.
test('the transcript dialog opens a finished view at its first row and a running one at its last', async () => {
  const data = { ...run(['--history', 'none'], { sessionId: 'fixture-request' }), sessions: [earlier] };
  const rows = Array.from({ length: 450 }, (_, i) => ({ i, at: i, kind: 'reply', summary: 'Row ' + i, tokens: 1 }));
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of row ' + q.get('entry') }] };
    const from = Number(q.get('from')), limit = Number(q.get('limit'));
    return { file: 'x', version: 1, total: rows.length, rows: rows.slice(from, from + limit) };
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  const opened = async (hash, agents) => {
    const p = loadPage(agents ? { ...data, agents: data.agents.map((a) => ({ ...a, finished: agents[a.id] ?? a.finished })) } : data, { live: true, hash, fetch: answer });
    p.el('tlist').insertBefore = () => {};
    // The list's end in view: the next page loads.
    p.el('tmore').getBoundingClientRect = () => ({ top: 0 });
    p.el('tlist').getBoundingClientRect = () => ({ bottom: 100 });
    await settle();
    assert.deepEqual(p.errors.map(String), []);
    return /text of row (\d+)/.exec(String(p.el('tview').innerHTML))?.[1];
  };
  assert.equal(await opened('#transcript=1'), '449', 'the session itself: at its last row');
  assert.equal(await opened('#session=s-old&transcript=1'), '0', 'an earlier session: at its first');
  assert.equal(await opened('#agent=a1&transcript=1', { a1: true }), '0', 'a subagent that finished');
  assert.equal(await opened('#agent=a1&transcript=1', { a1: false }), '449', 'a subagent still running');
});

// The dialog's search: the server finds the rows, the list hides the others and marks the matches in what it shows, the
// first row found is selected, its button shows it among the rows around it, and Escape in the box lists every row
// again; both keep the row selected.
test('the transcript dialog searches its rows and marks the matches', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const rows = [{ i: 0, at: 0, kind: 'prompt', summary: 'First', tokens: 10 }, { i: 1, at: 1, kind: 'reply', summary: 'Second <b>', tokens: 20 }];
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams;
    if (q.has('q')) return { file: 'fixture-exact', version: 1, total: 2, hits: q.get('q') === 'ond <' ? [1] : [] };
    if (q.has('entry')) return { summary: 'row', sections: [{ label: 'Text', tokens: 1, text: 'text of ' + rows[q.get('entry')].summary }] };
    return { file: 'fixture-exact', version: 1, total: 2, rows };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  p.el('tlist').insertBefore = (el) => {
    const cls = new Set(String(el.className).split(' '));
    el.classList = { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
    el.missing = () => cls.has('miss');
    inserted.push(el);
  };
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  const find = p.el('tfind'), type = async (text) => { find.value = text; find.oninput(); p.fire('flush'); await settle(); await settle(); };
  assert.equal(p.el('tctx').hidden, true, 'no search: no button');

  await type('ond <');
  assert.deepEqual(p.errors.map(String), []);
  assert.ok(p.fetched.includes('/transcript?q=ond%20%3C'), 'the server searches');
  assert.deepEqual(inserted.map((el) => el.missing()), [true, false], 'only the row found is listed');
  assert.match(inserted[1].innerHTML, /<span class="t">Sec<mark>ond &lt;<\/mark>b&gt;<\/span>/, 'its match marked in the list, escaped');
  assert.match(String(p.el('tview').innerHTML), /text of Sec<mark>ond &lt;<\/mark>b&gt;/, 'selected, its match marked in the pane');
  assert.equal(p.el('tnote').textContent, '1 of 2 rows');
  p.fire('keydown', { key: 'Enter', target: find, preventDefault() {} });
  assert.deepEqual(p.errors.map(String), []);
  assert.equal(p.el('tctx').hidden, false, 'a row found selected: its button');

  p.el('tctx').onclick();
  await settle();
  assert.equal(find.value, '', 'the search cleared');
  assert.deepEqual(inserted.map((el) => el.missing()), [false, false], 'every row listed');
  assert.doesNotMatch(inserted[1].innerHTML, /<mark>/);
  assert.match(String(p.el('tview').innerHTML), /text of Second &lt;b&gt;/, 'the row found still selected, unmarked');
  assert.equal(p.el('tctx').hidden, true);
  assert.equal(p.el('tnote').textContent, '2 rows');

  await type('ond <');

  p.fire('keydown', { key: 'Escape', target: find, preventDefault() {} });
  await settle();
  assert.equal(p.el('tdlg').hidden, false, 'Escape in a box with text clears it, not the dialog');
  assert.deepEqual(inserted.map((el) => el.missing()), [false, false]);
  assert.doesNotMatch(inserted[1].innerHTML, /<mark>/);
  assert.equal(p.el('tnote').textContent, '2 rows');
});

// The dialog keeps up with its transcript: it starts over for another one (after /clear), fetches the rows it shows
// again when the server rebuilt them, and catches up when opened again.
test('the transcript dialog starts over after /clear, refreshes rebuilt rows, and catches up when reopened', async () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  const row = (i, summary, extra) => ({ i, at: i, kind: 'prompt', summary, tokens: 1, ...extra });
  let state = { file: 'a', version: 1, rows: [row(0, 'A0'), row(1, 'A1')] };
  const answer = (url) => {
    const q = new URL(url, 'http://x').searchParams, from = Number(q.get('from')), limit = Number(q.get('limit'));
    if (q.has('entry')) return { summary: 'row', sections: [] };
    return { file: state.file, version: state.version, total: state.rows.length, rows: state.rows.slice(from, from + limit) };
  };
  const p = loadPage(data, { live: true, hash: '#transcript=1', fetch: answer });
  const inserted = [];
  p.el('tlist').insertBefore = (el) => inserted.push(el);
  p.el('tlist').querySelectorAll = () => inserted;
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const summaries = () => inserted.map(summary);
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1']);
  p.fire('keydown', { key: 'ArrowUp', target: {}, preventDefault() {} }); // the first row selected
  await settle();

  // Rebuilt: the same rows, now the first with a link to the agent it started, and one more.
  state = { file: 'a', version: 2, rows: [row(0, 'A0', { kind: 'call', agent: 'a1' }), row(1, 'A1'), row(2, 'A2')] };
  p.streams.at(-1).send({ ...data, usage: '1' });
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1', 'A2']);
  assert.match(inserted[0].innerHTML, /class="kind">call</, 'the rebuilt row is drawn again');
  assert.match(String(p.el('tview').innerHTML), /data-agent="a1"/, 'and so is the selected one, in the pane');

  // Closed, and the session gains a row meanwhile: opening it again catches up.
  p.location.hash = '#'; p.fire('hashchange');
  state.rows.push(row(3, 'A3'));
  p.location.hash = '#transcript=1'; p.fire('hashchange');
  await settle();
  assert.deepEqual(summaries(), ['A0', 'A1', 'A2', 'A3']);

  // /clear: another transcript, with fewer rows.
  state = { file: 'b', version: 3, rows: [row(0, 'B0')] };
  inserted.length = 0;
  p.streams.at(-1).send({ ...data, usage: '2' });
  await settle();
  assert.deepEqual(summaries(), ['B0']);
  assert.deepEqual(p.errors.map(String), []);
});

// The live indicator, whose hover says whether the figures are exact and when the last reply came in, is live-only.
test('a static page says in its header whether the figures are exact, and as of when', () => {
  const data = run(['--history', 'none'], { sessionId: 'fixture-exact' });
  assert.match(data.asOf, /^exact, last reply at /);
  const stat = (live) => String(loadPage(data, { live }).el('stat').innerHTML);
  assert.ok(stat(false).includes(data.asOf), stat(false));
  assert.ok(!stat(true).includes(data.asOf), 'the live page has it on the live indicator');
});
