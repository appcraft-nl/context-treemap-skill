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
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentItem, contentList, tileItems } from './lib/content.mjs';
import { contextModel, runContext } from './lib/context.mjs';
import { scanHistory } from './lib/history.mjs';
import { liveSession } from './lib/messages.mjs';
import { buildData, missingServers, summary } from './lib/model.mjs';
import { page } from './lib/page.mjs';
import { isContextOutput, readEntries, sessionTranscript, transcriptChain } from './lib/transcript.mjs';
import { sourceHash, sourceStamp } from './lib/version.mjs';

// ---------- options ----------
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const VALUE_FLAGS = ['-o', '--history', '--days', '--editor'];
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
// Absolute, so the opener (e.g. Explorer, which ignores our cwd) finds it and the printed path works anywhere.
const outPath = resolve(opt('-o', join(tmpdir(), 'context-treemap.html')));
const historyScope = opt('--history', 'project');
const days = Number(opt('--days', 0)) || 0;
const input = args.find((a, i) => (a === '-' || !a.startsWith('-')) && !VALUE_FLAGS.includes(args[i - 1]));

// ---------- --serve and --stop: the launcher ----------
// `--serve` starts this script again as a detached server (marked by SERVER_ENV) and waits only until it is listening:
// the server does all the work once, sends back its URL and summary, and keeps running after this process returns.
// One server per session; its pid, URL and key (this script's version and the arguments) are kept in a state file, so
// running --serve again reuses it. A run with another key, or one that finds the page stale, replaces it and passes
// its port on (PORT_ENV) so that an open page's event stream reconnects. A server also replaces itself when its script
// changes (handOver); the version in the key still catches one that missed that, such as a server from before it.
// While it hands over, its state says so (handingOver), and a run waits for the new server rather than start another.
// The server keeps its `claude -p /context` output next to the state file (contextPath), so the servers that replace
// it in the session skip that 10–60s run; an explicit --fresh, --stop and the idle timeout forget it.
// RECHECK_ENV: the wait in ms before each background `claude -p /context` (recheckContext), for the tests.
// FOLLOW_ENV: the transcript the server that handed over was showing (after /clear, not this session's).
const SERVER_ENV = 'CONTEXT_TREEMAP_SERVER', PORT_ENV = 'CONTEXT_TREEMAP_PORT', RECHECK_ENV = 'CONTEXT_TREEMAP_RECHECK_MS';
const FOLLOW_ENV = 'CONTEXT_TREEMAP_FOLLOW';
const isServer = process.env[SERVER_ENV] === '1';
const statePathOf = (id) => join(tmpdir(), 'context-treemap-' + id + '.json');
const stateOf = (transcript) => statePathOf(basename(transcript, '.jsonl'));
let statePath = statePathOf(process.env.CLAUDE_CODE_SESSION_ID ?? 'no-session'); // the server moves it after /clear
const contextPath = () => statePath.replace(/\.json$/, '.context.json');
const scriptPath = fileURLToPath(import.meta.url), scriptDir = dirname(scriptPath);
const buildStamp = sourceStamp(scriptDir), build = sourceHash(scriptDir); // this script's version (all its files); the
// stamp first, so a change in between shows as a change of stamp
const serverKey = () => JSON.stringify([build, ...args.filter((a) => !['--serve', '--no-open'].includes(a))]);
const fail = (msg) => { console.error(msg); process.exit(1); };
// The editor that skill links open in, as its URL scheme: --editor, else the first of $VISUAL and $EDITOR it knows.
// --editor takes the names on the left (the documented ones); $VISUAL and $EDITOR also the commands on the right.
const EDITOR_SCHEMES = { vscode: 'vscode', 'vscode-insiders': 'vscode-insiders', vscodium: 'vscodium', cursor: 'cursor', windsurf: 'windsurf', zed: 'zed' };
const EDITOR_COMMANDS = { ...EDITOR_SCHEMES, code: 'vscode', 'code-insiders': 'vscode-insiders', codium: 'vscodium' };
function editorScheme() {
  const chosen = opt('--editor');
  if (flag('--editor') && (!chosen || chosen.startsWith('-'))) fail('--editor needs a value: one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  if (chosen === 'none') return null;
  if (chosen) return EDITOR_SCHEMES[chosen] ?? fail('--editor must be one of ' + Object.keys(EDITOR_SCHEMES).join(', ') + ', or none.');
  const command = (v) => v && basename(v.trim().split(/\s+/)[0]).replace(/\.(exe|cmd)$/i, '').toLowerCase();
  return [process.env.VISUAL, process.env.EDITOR].map((v) => EDITOR_COMMANDS[command(v)]).find(Boolean) ?? null;
}
// stdout to a pipe is asynchronous on macOS: let it drain before exiting, or the summary gets cut off.
const exitAfterOutput = () => new Promise((r) => process.stdout.write('', r)).then(() => process.exit(0));
if (flag('--stop')) { stopServer(true); rmSync(contextPath(), { force: true }); await exitAfterOutput(); }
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

function readState(path = statePath) { // the running server of this session, or null
  try { const s = JSON.parse(readFileSync(path, 'utf8')); process.kill(s.pid, 0); return s; } catch { return null; }
}
// Returns the server it stopped (its state), or null.
function stopServer(say) {
  const s = readState();
  if (s) try { process.kill(s.pid, 'SIGTERM'); } catch {}
  rmSync(statePath, { force: true });
  if (say) console.log(s ? 'Stopped the live treemap at ' + s.url : 'No live treemap is running for this session.');
  return s;
}
// Starts this script as a detached server on `port` (0: any) with its output to `out`; resolves its ready message, or
// null if it did not start. The promise carries the process as `child`.
function startServer(port, out, env = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    detached: true, windowsHide: true, stdio: ['ignore', out, out, 'ipc'], env: { ...process.env, [SERVER_ENV]: '1', [PORT_ENV]: String(port), ...env },
  });
  const ready = new Promise((r) => { child.once('message', r); child.once('exit', () => r(null)); child.once('error', () => r(null)); })
    .then((ready) => { if (ready) { child.removeAllListeners(); child.disconnect(); child.unref(); } return ready; });
  return Object.assign(ready, { child });
}
// Reports the server's URL and summary and returns true, or prints its log and returns false if it did not start.
async function launchServer() {
  let running = readState();
  // A server handing over to a changed script: wait for the new one, which a run of the same script can reuse.
  for (const end = Date.now() + 60e3; running?.handingOver && Date.now() < end; running = readState())
    await new Promise((r) => setTimeout(r, 100));
  if (running?.key === serverKey()) { // 409: a new server would read a newer snapshot (snapshotDrift)
    const text = await fetch(running.url + 'summary').then((r) => (r.ok ? r.text() : null), () => null);
    if (text != null) { report(running.url, text, []); return true; }
  }
  if (running) stopServer(false); // the new server takes over its port once it has let go of it
  if (flag('--fresh')) rmSync(contextPath(), { force: true }); // asked for a new measurement
  const logPath = statePath.replace(/\.json$/, '.log'), log = openSync(logPath, 'w');
  const starting = startServer(running ? new URL(running.url).port : 0, log);
  closeSync(log);
  process.stderr.write('Starting the live treemap server …\n');
  const ready = await starting;
  if (!ready) {
    process.stderr.write(readFileSync(logPath, 'utf8'));
    process.stderr.write('Warning: the live treemap server did not start; its log is ' + logPath + '\n');
    if (!serveFlag) process.stderr.write('Writing a static page instead.\n');
    return false;
  }
  report(ready.url, ready.summary, ready.warnings);
  return true;
}
// What both modes print: the page's location, then the summary.
function report(where, text, warnings) {
  for (const w of warnings) process.stderr.write('Warning: ' + w + '\n');
  console.log(where);
  console.log('\n' + text);
  if (!flag('--no-open')) openInBrowser(where);
}

// ---------- /context: read, parse, normalize ----------
// `claude -p /context` takes 10–60s, so it runs in the background while the transcripts are read; `md` waits for it.
// The transcript the page shows and what has been read of it: its entries, the bytes read so far (offset), and the
// index of the /context output the categories come from (snapshotAt: -1 when there is none, as in a session that /clear
// started after it). The server switches it to the next transcript after /clear; only readTranscript sets it.
const tx = { file: null, entries: null, offset: 0, snapshotAt: -1 };
// Reads `file` from the start. A rewrite of the same transcript keeps its snapshot; another transcript has none.
function readTranscript(file) {
  const { entries, next } = readEntries(file);
  Object.assign(tx, { snapshotAt: file === tx.file ? tx.snapshotAt : -1, file, entries, offset: next });
}
let md, fresh = false;
if (input === '-') md = readFileSync(0, 'utf8');
else if (input) md = readFileSync(input, 'utf8');
else {
  if (sessionFile) readTranscript(sessionFile);
  if (tx.entries && !flag('--fresh')) tx.snapshotAt = tx.entries.findLastIndex(isContextOutput);
  if (tx.snapshotAt >= 0) md = tx.entries[tx.snapshotAt].message.content;
  else if (isServer && existsSync(contextPath())) { md = readFileSync(contextPath(), 'utf8'); fresh = true; } // a server before this one ran it
  else {
    process.stderr.write('Running `claude -p /context` for the fixed categories …\n');
    md = runContext();
    fresh = true;
  }
}
let live = tx.entries ? liveSession(tx.entries) : null; // --serve replaces it on every transcript change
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
};

if (isServer) await serve();
else {
  const { data, warnings } = buildData(live, inputs);
  writeFileSync(outPath, page(data, null));
  report(outPath, summary(data), warnings);
}

// ---------- the live server (--serve) ----------
// Serves the page at /, pushes the page model at /events (SSE) whenever the transcript changes, and the summary at
// /summary. Claude Code appends to the transcript as replies, tool results and attachments arrive; each poll reads only
// the new complete lines and rebuilds the model from the whole session. It stops when no page has been open for a while.
async function serve() {
  const IDLE_MS = 10 * 60e3, POLL_MS = 1000, HEARTBEAT_MS = 20e3;
  // Started by a handover after /clear: show the transcript the old server showed, under that session's state.
  const follow = process.env[FOLLOW_ENV];
  if (follow && follow !== tx.file && existsSync(follow)) { readTranscript(follow); statePath = stateOf(follow); live = liveSession(tx.entries); }
  const clients = new Set();
  // The details barely change during a session but are the bulk of the model: they go out as their own event, only
  // when they change.
  const encode = ({ details, ...rest }) => [JSON.stringify(rest), JSON.stringify(details)];
  // stale: the page drifted from its snapshot in a way a new server would fix (see snapshotDrift), so /summary answers
  // 409 and the next run starts one.
  let { data, warnings, restart: stale } = buildData(live, inputs), [json, detailsJson] = encode(data), port = 0, idle;
  const send = (res) => res.write('data: ' + json + '\n\n');
  const sendDetails = (res) => res.write('event: details\ndata: ' + detailsJson + '\n\n');
  const server = createServer((req, res) => {
    // Only pages from this server: a DNS-rebinding page on another host name can't read the session.
    if (req.headers.host !== '127.0.0.1:' + port && req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(data, build));
    else if (path === '/summary') res.writeHead(stale ? 409 : 200, { 'content-type': 'text/markdown; charset=utf-8' }).end(summary(data));
    else if (path === '/content') { // ?key=…: the list of a tile's items; &item=N: one of them in full
      const q = url.searchParams, items = tileItems(live, q.get('key') ?? '');
      const item = q.has('item') ? items[Number(q.get('item'))] : null;
      const body = q.has('item') ? item && contentItem(item) : items.length && contentList(items);
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body || null));
    }
    else if (path === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('event: build\ndata: ' + JSON.stringify(build) + '\n\n'); // a page from another version reloads
      sendDetails(res); send(res); // the page may be older than the model
      clients.add(res); keepAlive();
      req.on('close', () => { clients.delete(res); keepAlive(); });
    } else res.writeHead(404).end();
  });
  // When this script changes (an edit, a pull: any of its files), hand over to a new server running it. The files'
  // sizes and mtimes are checked every poll; a change is acted on once they have stayed the same for a poll, so a save
  // in parts restarts once. A version that doesn't start is not tried again until the script changes once more.
  let stampSeen = buildStamp, changed = false;
  function checkScript() {
    const stamp = sourceStamp(scriptDir);
    if (stamp !== stampSeen) { stampSeen = stamp; changed = true; return; }
    if (!changed || handingOver) return;
    changed = false;
    if (stamp && sourceHash(scriptDir) !== build) handOver();
  }
  // Start this script again as a new server on this port, so the open pages reconnect to it. This one exits once the
  // new one is listening; if that fails, it takes the port back.
  let handingOver = false, successor = null; // successor: the new server's process while it starts
  async function handOver() {
    handingOver = true;
    claimState({ handingOver: true });
    server.close();
    for (const c of clients) c.end();
    const starting = startServer(port, 'inherit', { [FOLLOW_ENV]: tx.file }); // its output goes to this one's log
    successor = starting.child;
    const ready = await starting;
    successor = null;
    if (ready) return shutdown();
    console.error('The changed script did not start a server; this one keeps running.');
    handingOver = false;
    await listen(port).catch(shutdown);
    claimState();
  }
  // No page for IDLE_MS: stop, and forget the `claude -p /context` output, which may be out of date by the next run.
  function keepAlive() {
    clearTimeout(idle);
    if (!clients.size) idle = setTimeout(() => { rmSync(contextPath(), { force: true }); shutdown(); }, IDLE_MS);
  }
  // The transcript to show: after /clear, the newest one the chain leads to. When that session already started a
  // server of its own, this one stops following and keeps its pages until they close.
  const currentTranscript = transcriptChain(Date.now());
  let following = true;
  function nextTranscript() {
    if (!following) return tx.file;
    const file = currentTranscript(tx.file);
    if (file !== tx.file && readState(stateOf(file))) { following = false; return tx.file; }
    return file;
  }
  // Each poll reads the new complete lines; another transcript, or one that was rewritten, is read from the start.
  function update() {
    const file = nextTranscript(), switched = file !== tx.file;
    try {
      const r = !switched && readEntries(file, tx.offset);
      if (!r || r.size < tx.offset) readTranscript(file);
      else if (r.entries.length) { tx.entries.push(...r.entries); tx.offset = r.next; }
      else return;
    } catch { return; } // it may be mid-rename; the next poll retries
    if (switched) { releaseState(); statePath = stateOf(file); claimState(); } // --serve in the new session finds this server
    live = liveSession(tx.entries);
    publish();
  }
  // Rebuilds the page model and pushes what changed.
  function publish() {
    ({ data, restart: stale } = buildData(live, inputs));
    const [next, nextDetails] = encode(data);
    if (nextDetails !== detailsJson) { detailsJson = nextDetails; clients.forEach(sendDetails); }
    if (next !== json) { json = next; clients.forEach(send); }
  }
  // `claude -p /context` can run before a slow MCP server connects, leaving its sizes estimated (≈). While a server is
  // missing, run it again in the background a few times, and take a run that lists every server the current one does
  // and more of the missing ones. Some servers never connect for `claude -p`, so it stops after RECHECKS tries, and
  // remembers the servers still missing next to the state file (which stopping a server removes): a new server of the
  // session that misses the same ones skips the rechecks. That expires after RECHECK_TTL, as a server may connect later.
  async function recheckContext() {
    const RECHECKS = 2, RECHECK_TTL = 60 * 60 * 1000 /* 1 hour */, waitMs = Number(process.env[RECHECK_ENV]) || 20e3;
    const path = statePath.replace(/\.json$/, '.rechecked.json'), missing = () => JSON.stringify(missingServers(live, inputs).sort());
    try {
      const done = JSON.parse(readFileSync(path, 'utf8'));
      if (done.missing === missing() && Date.now() - done.time < RECHECK_TTL) return;
    } catch {} // none yet
    for (let i = 0; i < RECHECKS && missingServers(live, inputs).length; i++) {
      await new Promise((r) => setTimeout(r, waitMs).unref());
      if (handingOver) return; // the new server rechecks
      const text = await runContext().catch(() => null), ctx = text && contextModel(text);
      if (handingOver) return;
      if (!ctx) continue;
      const names = new Set(ctx.mcp.servers.map((s) => s.name));
      if (inputs.ctx.mcp.servers.every((s) => names.has(s.name)) && missingServers(live, inputs).some((n) => names.has(n))) { md = text; saveContext(); inputs.ctx = ctx; publish(); }
    }
    if (missingServers(live, inputs).length) writeFileSync(path, JSON.stringify({ missing: missing(), time: Date.now() }));
  }
  // The state file that makes --serve in the session find this server; another server may have replaced it.
  const claimState = (extra) => { writeFileSync(statePath, JSON.stringify({ pid: process.pid, url, key: serverKey(), ...extra })); saveContext(); };
  // The `claude -p /context` output, for the servers that replace this one (under the session it follows now). Written
  // whole, through a rename, as the next server may read it meanwhile.
  function saveContext() { if (fresh) { writeFileSync(contextPath() + '.tmp', md); renameSync(contextPath() + '.tmp', contextPath()); } }
  const releaseState = () => { if (readState()?.pid === process.pid) rmSync(statePath, { force: true }); };
  function shutdown() {
    successor?.kill(); // stopped while handing over: the run that stopped it starts the next server
    for (const c of clients) c.end();
    server.close();
    releaseState();
    process.exit(0);
  }
  // The port of the server this one replaced, if it is still free, so the open page's event stream reconnects.
  const listen = (p) => new Promise((r, j) => server.once('error', j).listen(p, '127.0.0.1', () => { server.off('error', j); r(); }));
  // The server it replaced may hold it for a moment after its SIGTERM; when it is taken for longer, any free port.
  const wanted = Number(process.env[PORT_ENV]) || 0;
  for (const end = Date.now() + 3000; ;) {
    const e = await listen(wanted).then(() => null, (e) => e);
    if (!e) break;
    if (!wanted) throw e;
    if (e.code !== 'EADDRINUSE' || Date.now() > end) { await listen(0); break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  port = server.address().port;
  const url = 'http://127.0.0.1:' + port + '/';
  setInterval(() => { update(); checkScript(); }, POLL_MS);
  setInterval(() => clients.forEach((c) => c.write(': ping\n\n')), HEARTBEAT_MS).unref();
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);
  keepAlive();
  claimState();
  process.send({ url, summary: summary(data), warnings });
  process.disconnect();
  recheckContext();
}

// Open a file or URL with the OS default handler; if that fails, the printed path is enough.
function openInBrowser(target) {
  // Without a display, xdg-open fails silently (or grabs a terminal browser), so say why nothing opened.
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    process.stderr.write('No display found; open the address above in a browser.\n');
    return;
  }
  const cmd = { darwin: 'open', win32: 'explorer.exe' }[process.platform] ?? 'xdg-open';
  const child = spawn(cmd, [target], { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write(`Could not start ${cmd}; open the address above in a browser.\n`));
  child.unref();
}
