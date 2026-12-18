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
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentTracker } from './lib/agents.mjs';
import { contextModel, runContext } from './lib/context.mjs';
import { scanHistory } from './lib/history.mjs';
import { OPEN_PAGES, SERVER_ENV, besideState, readState, startServer, statePathOf } from './lib/instance.mjs';
import { liveSession } from './lib/messages.mjs';
import { buildData, summary } from './lib/model.mjs';
import { page } from './lib/page.mjs';
import { serve } from './lib/server.mjs';
import { isContextOutput, readTranscript, sessionTranscript } from './lib/transcript.mjs';
import { sourceVersion } from './lib/version.mjs';
/** @import { Entry, Live, Tx } from './lib/types.js' */

// ---------- options ----------
const args = process.argv.slice(2);
/** @param {string} n */
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days', '--editor'];
// The value after option `n`; undefined when it is not given, or given last without a value.
/** @param {string} n */
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o') ?? join(tmpdir(), 'context-treemap.html'));
const historyScope = opt('--history') ?? 'project';
const days = Number(opt('--days')) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

// ---------- --serve and --stop: the launcher (see lib/instance.mjs) ----------
const isServer = process.env[SERVER_ENV] === '1';
const statePath = statePathOf(process.env.CLAUDE_CODE_SESSION_ID ?? 'no-session'), contextPath = besideState(statePath, '.context.json');
const scriptPath = fileURLToPath(import.meta.url), scriptDir = dirname(scriptPath), argv = [scriptPath, ...args];
// This script's version (all its files), read on first use: only the launcher and the server need it, so a static page
// reads no source. A server reads it at once, as close as it gets to the code it loaded.
/** @type {{ stamp: string | null, hash: string } | undefined} */
let scriptVersion;
const version = () => (scriptVersion ??= sourceVersion(scriptDir));
if (isServer) version();
// The server's key: a running server with another (another version or arguments) is replaced.
const serverKey = () => JSON.stringify([version().hash, ...args.filter((a) => !['--serve', '--no-open'].includes(a))]);
/**
 * @param {string} msg
 * @returns {never}
 */
const fail = (msg) => { console.error(msg); process.exit(1); };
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
// stdout to a pipe is asynchronous on macOS: let it drain before exiting, or the summary gets cut off.
const exitAfterOutput = () => new Promise((r) => process.stdout.write('', r)).then(() => process.exit(0));
if (flag('--stop')) { stopServer(true); rmSync(contextPath, { force: true }); await exitAfterOutput(); }
const editor = editorScheme(); // checked before --serve starts a server that would fail on it
// Inside a session the page is live by default; a saved dump, -o or --static make a file instead.
// --serve asks for the live page, and fails rather than write a file.
const serveFlag = flag('--serve');
if (serveFlag && flag('--static')) fail('--serve and --static exclude each other.');
const sessionFile = input ? null : sessionTranscript();
if (!isServer && serveFlag) {
  if (input) fail('--serve follows a live session; it cannot watch a saved /context dump.');
  if (!sessionFile) fail("--serve needs this session's transcript (CLAUDE_CODE_SESSION_ID): run it inside Claude Code.");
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

// ---------- what the page is built from: the session and its /context output ----------
// `claude -p /context` takes 10–60s, so it runs in the background while the transcripts are read; `md` waits for it.
// The transcript the page shows and what has been read of it: its entries, the bytes read so far (offset), and the
// index of the /context output the categories come from (snapshotAt: -1 when there is none, as in a session that /clear
// started after it). The server switches it to the next transcript after /clear; only readTranscript sets it.
/** @type {Tx} */
const tx = { file: null, entries: null, offset: 0, snapshotAt: -1 };
let md, fresh = false;
if (input === '-') md = readFileSync(0, 'utf8');
else if (input) md = readFileSync(input, 'utf8');
else {
  if (sessionFile) readTranscript(tx, sessionFile);
  if (tx.entries && !flag('--fresh')) tx.snapshotAt = tx.entries.findLastIndex(isContextOutput);
  if (tx.snapshotAt >= 0) md = /** @type {string} */ (/** @type {Entry[]} */ (tx.entries)[tx.snapshotAt].message?.content); // isContextOutput
  else if (isServer && existsSync(contextPath)) { md = readFileSync(contextPath, 'utf8'); fresh = true; } // a server before this one ran it
  else {
    process.stderr.write('Running `claude -p /context` for the fixed categories …\n');
    md = runContext();
    fresh = true;
  }
}
const live = tx.entries ? liveSession(tx.entries) : null; // the server replaces it on every transcript change
// The project's folder name, from where the session ran: the page's hover text for the main session.
const cwd = tx.entries?.find((o) => typeof o.cwd === 'string')?.cwd, project = cwd ? basename(cwd) : null;
const trackAgents = agentTracker(); // the server goes on reading the agents' transcripts where this left off
const agents = tx.file ? trackAgents(tx.file) : []; // read while `claude -p /context` runs
// The transcript can be large, and the items the split filed point into it: only the server needs them again.
if (!isServer) { tx.entries = null; if (live) live.items = null; }
const history = scanHistory(historyScope, days);
md = await md;
// What the page model is built from besides `live`: the /context model (ctx; the server replaces it when a later
// `claude -p /context` lists servers the first run missed, see recheckContext), the transcript, the history scan, where
// the /context output came from (fresh: `claude -p /context`), --fresh and the editor.
const inputs = {
  ctx: contextModel(md) ?? fail('Could not find the "Estimated usage by category" table in the input.'),
  tx, history, fresh, freshFlag: flag('--fresh'), sessionFile, editor,
  agents, agent: null, project,
};

// A server always reads its session's transcript, so `live` is set.
if (isServer) await serve({ live: /** @type {Live} */ (live), md, inputs, trackAgents, statePath, key: serverKey(), argv, version: { dir: scriptDir, ...version() } });
else {
  const { data, warnings } = buildData(live, inputs);
  writeFileSync(outPath, page(data, null));
  report(outPath, summary(data), warnings);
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
