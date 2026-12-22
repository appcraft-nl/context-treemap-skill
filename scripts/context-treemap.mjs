#!/usr/bin/env node
// Render the context window of a Claude Code session as a SequoiaView-style cushion treemap.
//
//   node context-treemap.mjs                 # inside Claude Code: this session as it is now; the fixed categories come from
//                                            # the session's latest /context output, or else from `claude -p /context`
//   node context-treemap.mjs ctx.md          # a saved /context markdown dump
//   claude -p /context | node context-treemap.mjs -
//   options: -o <file.html>          output path (default: $TMPDIR/context-treemap.html)
//            --history project|all|none  transcripts to scan for skills and servers never used (default: project = cwd)
//            --days <n>               only transcripts from the last n days
//            --fresh                  ignore the session's /context output; always run `claude -p /context`
//            --no-open                don't open the browser
//            --serve                  keep the page live (the default inside a session, without -o or a dump): a
//                                     background server on 127.0.0.1 watches this session's transcript and pushes every
//                                     change to the page (SSE); prints its URL and returns
//            --static                 write a static page even inside a session
//            --stop                   stop this session's live server
//            --editor <name>          editor that skill folders open in: vscode, cursor, windsurf, zed, … or none
//                                     (default: from $VISUAL or $EDITOR)
//
// The script builds the whole model (treemap nodes, sidebar sections, header); the page only draws it.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentTracker } from './lib/agents.mjs';
import { OPEN_PAGES, SERVER_ENV, besideState, readState, startServer, statePathOf } from './lib/instance.mjs';
import { readTranscript } from './lib/jsonl.mjs';
import { summary } from './lib/summary.mjs';
import { claudeProvider } from './lib/providers/claude/index.mjs';
import { page } from './lib/page.mjs';
import { serve } from './lib/server.mjs';
import { sourceVersion } from './lib/version.mjs';
/** @import { Provider, SessionRef, Tx, ViewInputs } from './lib/types.js' */

// ---------- options ----------
const args = process.argv.slice(2);
/** @param {string} n */
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days', '--editor', '--provider', '--session'];
// The value after option `n`; undefined when it is not given, or given last without a value.
/** @param {string} n */
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o') ?? join(tmpdir(), 'context-treemap.html'));
const historyScope = opt('--history') ?? 'project';
const days = Number(opt('--days')) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

/** @param {string} msg @returns {never} */
function fail(msg) { console.error(msg); process.exit(1); }
const providerName = opt('--provider'), explicitId = opt('--session');
if (flag('--provider') && providerName !== 'claude' && providerName !== 'codex') fail('--provider must be claude or codex.');
if (flag('--session') && (!explicitId || explicitId.startsWith('-'))) fail('--session needs a conversation ID.');
if (input && (providerName === 'codex' || explicitId)) fail('Saved /context dumps are supported by Claude without --session.');
const claude = claudeProvider();
const codexIdentity = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
const codex = !input && providerName !== 'claude' && (providerName === 'codex' || explicitId || codexIdentity)
  ? (await import('./lib/providers/codex/index.mjs')).codexProvider() : null;
const claudeId = explicitId ?? claude.identity(), codexId = explicitId ?? codex?.identity();
const claudeSession = !input && providerName !== 'codex' && claudeId ? claude.findSession(claudeId) : null;
const codexSession = codex && codexId ? codex.findSession(codexId) : null;
// The editor that skill links open in, as its URL scheme: --editor, else the first of $VISUAL and $EDITOR it knows.
// --editor takes the names on the left (the documented ones); $VISUAL and $EDITOR also the commands on the right.
/** @type {Record<string, string>} */
const EDITOR_SCHEMES = { vscode: 'vscode', 'vscode-insiders': 'vscode-insiders', vscodium: 'vscodium', cursor: 'cursor', windsurf: 'windsurf', zed: 'zed' };
/** @type {Record<string, string>} */
const EDITOR_COMMANDS = { ...EDITOR_SCHEMES, code: 'vscode', 'code-insiders': 'vscode-insiders', codium: 'vscodium' };
function editorScheme() {
  const chosen = opt('--editor');
  if (flag('--editor') && (!chosen || chosen.startsWith('-'))) fail('--editor needs a value: one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  if (chosen === 'none') return null;
  if (chosen) return EDITOR_SCHEMES[chosen] ?? fail('--editor must be one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  /** @param {string} v */
  const command = (v) => basename(v.trim().split(/\s+/)[0]).replace(/\.(exe|cmd)$/i, '').toLowerCase();
  return [process.env.VISUAL, process.env.EDITOR].map((v) => v && EDITOR_COMMANDS[command(v)]).find(Boolean) ?? null;
}
if (claudeSession && codexSession) fail('Both Claude and Codex conversations match; choose one with --provider.');
if (providerName === 'codex' || codexSession || (codex && !claudeSession && !explicitId && codexId)) {
  if (!codex) fail('Codex provider is unavailable.');
  if (!codexSession && !flag('--stop')) fail('Could not find a local Codex thread. Set --session to its thread ID.');
  if (flag('--fresh')) fail('--fresh is available for Claude /context baselines. Codex uses the recorded thread.');
  await runProvider(codex, codexSession, codexId);
} else {
  if (explicitId && !claudeSession && !(flag('--stop') && providerName === 'claude')) fail('Could not find that local conversation.');
  await runProvider(claude, claudeSession, claudeId);
}

/**
 * Run the CLI with the selected provider. The provider owns transcript interpretation and model preparation.
 * @template T
 * @template {ViewInputs<T>} I
 * @param {Provider<T,I>} provider
 * @param {SessionRef|null} session
 * @param {string|undefined} id fallback identity for --stop when the transcript disappeared
 */
async function runProvider(provider, session, id) {
  const isServer = process.env[SERVER_ENV] === '1';
  const statePath = statePathOf(session?.id ?? id ?? 'no-session', provider.name), contextPath = besideState(statePath, '.context.json');
  const scriptPath = fileURLToPath(import.meta.url), scriptDir = dirname(scriptPath), argv = [scriptPath, ...args];
  /** @type {{ stamp: string | null, hash: string } | undefined} */
  let scriptVersion;
  const version = () => (scriptVersion ??= sourceVersion(scriptDir));
  if (isServer) version();
  const serverKey = () => JSON.stringify([version().hash, ...args.filter((a) => !['--serve', '--no-open'].includes(a))]);
  // stdout to a pipe is asynchronous on macOS: let it drain before exiting, or the summary gets cut off.
  const exitAfterOutput = () => new Promise((r) => process.stdout.write('', r)).then(() => process.exit(0));
  if (flag('--stop')) { stopServer(true); rmSync(contextPath, { force: true }); await exitAfterOutput(); }
  const editor = editorScheme(); // checked before --serve starts a server that would fail on it
  // Inside a session the page is live by default; a saved dump, -o or --static make a file instead.
  // --serve asks for the live page, and fails rather than write a file.
  const serveFlag = flag('--serve');
  if (serveFlag && flag('--static')) fail('--serve and --static exclude each other.');
  const sessionFile = session?.file;
  if (!isServer && serveFlag) {
    if (input) fail('--serve follows a live session; it cannot watch a saved /context dump.');
    if (!sessionFile) fail("--serve needs a local conversation transcript; set --session or run inside the session.");
    if (!await launchServer()) fail('The live treemap server did not start.');
    await exitAfterOutput();
  }
  // Without --serve, a server that doesn't start leaves the static page.
  if (!isServer && !flag('--static') && !flag('-o') && sessionFile && await launchServer()) await exitAfterOutput();

  // Returns the server it stopped (its state), or null.
  /** @param {boolean} say */
  function stopServer(say) {
    const s = readState(statePath);
    if (s) try { process.kill(s.pid, 'SIGTERM'); } catch {}
    rmSync(statePath, { force: true });
    if (say) console.log(s ? 'Stopped the live treemap at ' + s.url : 'No live treemap is running for this session.');
    return s;
  }
  // Reports the server's URL and summary and returns true, or prints its log and returns false if it did not start.
  async function launchServer() {
    let running = readState(statePath);
    // A server handing over to a changed script: wait for the new one, which a run of the same script can reuse.
    for (const end = Date.now() + 60e3; running?.handingOver && Date.now() < end; running = readState(statePath))
      await new Promise((r) => setTimeout(r, 100));
    // Its summary (null on 409: a new server would read a newer snapshot, see snapshotDrift) and its open pages, which
    // stay, or reconnect to a server that replaces it on the same port.
    const answer = running && await fetch(running.url + 'summary')
      .then(async (r) => ({ text: r.ok ? await r.text() : null, pages: Number(r.headers.get(OPEN_PAGES)) || 0 }), () => null);
    const pages = answer?.pages ?? 0;
    if (running?.key === serverKey() && answer?.text != null) { report(running.url, answer.text, [], pages); return true; }
    if (running) stopServer(false); // the new server takes over its port once it has let go of it
    if (flag('--fresh')) rmSync(contextPath, { force: true }); // asked for a new measurement
    const logPath = besideState(statePath, '.log'), log = openSync(logPath, 'w');
    const starting = startServer(argv, running ? new URL(running.url).port : 0, log);
    closeSync(log);
    process.stderr.write('Starting the live treemap server …\n');
    const ready = await starting;
    if (!ready) {
      process.stderr.write(readFileSync(logPath, 'utf8'));
      process.stderr.write('Warning: the live treemap server did not start; its log is ' + logPath + '\n');
      if (!serveFlag) process.stderr.write('Writing a static page instead.\n');
      return false;
    }
    report(ready.url, ready.summary, ready.warnings, pages);
    return true;
  }
  // What both modes print: the page's location, then the summary. The page opens in a browser unless one is open already.
  /**
   * @param {string} where
   * @param {string} text
   * @param {string[]} warnings
   * @param {number} [pages] the pages of it open in a browser
   */
  function report(where, text, warnings, pages = 0) {
    for (const w of warnings) process.stderr.write('Warning: ' + w + '\n');
    console.log(where);
    console.log('\n' + text);
    if (pages) process.stderr.write('The live treemap is already open in a browser; not opening another tab.\n');
    else if (!flag('--no-open')) openInBrowser(where);
  }


  // Read the transcript once, then let the adapter prepare the context model and optional baseline.
  /** @type {Tx} */
  const tx = { file: null, entries: null, offset: 0 };
  if (session) readTranscript(tx, session.file);
  const live = tx.entries ? provider.analyze(tx.entries) : null;
  const trackAgents = agentTracker(provider);
  /** @type {ViewInputs<T>} */
  const base = { tx, editor, agents: [], agent: null, project: session?.cwd ? basename(session.cwd) : null };
  const preparing = provider.prepare(base, { input, session, explicitSession: flag('--session'), freshFlag: flag('--fresh'), isServer, statePath, historyScope, days });
  base.agents = session ? trackAgents(session) : []; // while any provider baseline is acquired
  const { inputs, baseline } = await preparing.catch((error) => fail(error.message ?? String(error)));
  inputs.agents = base.agents;
  if (isServer) {
    if (!session || live === null) fail('A live server needs a local conversation transcript.');
    await serve({ provider, session, live, inputs, baseline, trackAgents, statePath, key: serverKey(), argv, version: { dir: scriptDir, ...version() } });
  } else {
    tx.entries = null;
    const { data, warnings } = provider.buildData(live, inputs);
    writeFileSync(outPath, page(data, null));
    report(outPath, summary(data), warnings);
  }
}

// Open a file or URL with the OS default handler; if that fails, the printed path is enough.
/** @param {string} target */
function openInBrowser(target) {
  // Without a display, xdg-open fails silently (or grabs a terminal browser), so say why nothing opened.
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    process.stderr.write('No display found; open the address above in a browser.\n');
    return;
  }
  const cmd = /** @type {Record<string, string>} */ ({ darwin: 'open', win32: 'explorer.exe' })[process.platform] ?? 'xdg-open';
  const child = spawn(cmd, [target], { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write(`Could not start ${cmd}; open the address above in a browser.\n`));
  child.unref();
}
