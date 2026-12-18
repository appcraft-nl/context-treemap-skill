// The live server (--serve).
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { contentItem, contentList, tileItems } from './content.mjs';
import { contextModel, runContext } from './context.mjs';
import { FOLLOW_ENV, IDLE_ENV, OPEN_PAGES, PAUSED_IDLE_ENV, PORT_ENV, RECHECK_ENV, besideState, readState, startServer, stateOf } from './instance.mjs';
import { liveSession } from './messages.mjs';
import { agentInputs, buildData, earlierInputs, missingServers, summary } from './model.mjs';
import { page } from './page.mjs';
import { headReader, readEarlier, sessionLister, transcriptChain } from './sessions.mjs';
import { firstChanged, timeline } from './timeline.mjs';
import { readMore, readTranscript } from './transcript.mjs';
import { sourceHash, sourceStamp } from './version.mjs';
/** @import { ChildProcess } from 'node:child_process' */
/** @import { ServerResponse } from 'node:http' */
/** @import { Data, Inputs, Live, Picker, ServeStart, ServedTx, ServerState, TrackedAgent } from './types.js' */
/** @typedef {{ session: string | null, agent: string | null }} View a view a page shows: an earlier session's (or the current one's: null), or one of its subagents' (or none: null) */

// Serves the page at /, pushes the page model at /events (SSE) whenever the transcript changes, and the summary at
// /summary. Claude Code appends to the transcript as replies, tool results and attachments arrive; each poll reads only
// the new complete lines and rebuilds the model from the whole session. It stops when no page has been open for a while.
// `start`: what the launcher read, which the server owns from here on: the session (`live`), the /context output (`md`)
// and the other inputs of the page model, the state file, its key, the command that starts this script (`argv`, for a
// successor) and the script's version.
/** @param {ServeStart} start */
export async function serve({ live, md, inputs, trackAgents, statePath, key, argv, version: { dir: scriptDir, stamp: buildStamp, hash: build } }) {
  const tx = /** @type {ServedTx} */ (inputs.tx), contextPath = () => besideState(statePath, '.context.json');
  const IDLE_MS = Number(process.env[IDLE_ENV]) || 10 * 60e3, PAUSED_IDLE_MS = Number(process.env[PAUSED_IDLE_ENV]) || 2 * 3600e3;
  const POLL_MS = 1000, HEARTBEAT_MS = 20e3;
  // Started by a handover after /clear: show the transcript the old server showed, under that session's state.
  const follow = process.env[FOLLOW_ENV];
  if (follow && follow !== tx.file && existsSync(follow)) {
    readTranscript(tx, follow); statePath = stateOf(follow); live = liveSession(tx.entries); inputs.agents = trackAgents(tx.file);
  }
  // Each page's event stream, and the key of the view it shows (see /events, keyOf).
  /** @type {Map<ServerResponse, string>} */
  const clients = new Map();
  // The project's earlier sessions, for the picker; listed again as transcripts are added (see update).
  // The transcripts' heads, which listing the earlier sessions and following /clear (currentTranscript) both read.
  const headOf = headReader();
  const earlierSessions = sessionLister(headOf);
  inputs.sessions = earlierSessions(tx.file);
  // The details barely change during a session but are the bulk of the model: they go out as their own event, only
  // when they change. A model built once (an earlier session's, a subagent's that didn't change) keeps its details,
  // which are encoded once.
  /** @type {WeakMap<object, string>} */
  const detailsJson = new WeakMap();
  /**
   * @param {Data} data
   * @returns {[string, string]}
   */
  const encode = ({ details, ...rest }) => {
    let json = detailsJson.get(details);
    if (json === undefined) detailsJson.set(details, json = JSON.stringify(details));
    return [JSON.stringify(rest), json];
  };
  // stale: the page drifted from its snapshot in a way a new server would fix (see snapshotDrift), so /summary answers
  // 409 and the next run starts one.
  let { data, warnings, restart: stale } = buildData(live, inputs), port = 0;
  // The encoded model of each view a page shows, by its key: the session's, and each other one while a page shows it.
  /** @param {View} v */
  const keyOf = (v) => JSON.stringify([v.session, v.agent]);
  /**
   * @param {string} key
   * @returns {View}
   */
  const viewAtKey = (key) => { const [session, agent] = JSON.parse(key); return { session, agent }; };
  const MAIN = keyOf({ session: null, agent: null });
  /** @type {Map<string, [string, string]>} */
  const views = new Map([[MAIN, encode(data)]]);
  // The earlier sessions pages show, each read once (readEarlier), with the page model of each of its views that a
  // page asked for, built once (null: an agent it doesn't have): they no longer change, but for the picker.
  /** @type {Map<string, ReturnType<typeof readEarlier> & { models: Map<string | null, Data | null> }>} */
  const earlier = new Map();
  /** @param {string} id */
  function earlierOf(id) {
    if (!inputs.sessions?.some((s) => s.id === id)) return null;
    let e = earlier.get(id);
    if (!e) { try { e = { ...readEarlier(join(dirname(tx.file), id + '.jsonl')), models: new Map() }; } catch { return null; } earlier.set(id, e); }
    return e;
  }
  /** @returns {Picker} */
  const picker = () => ({ main: data.main, agents: data.agents, sessions: data.sessions });
  // The page model of each subagent of the session a page shows, with what it was built from: the agent's transcript
  // (`live`), the session's agents (agentsKey: its sidebar lists them) and the /context output. The picker in it is the
  // session's, as it is now.
  /** @type {Map<string, { live: Live, agents: string, ctx: Inputs['ctx'], model: Data | null }>} */
  const agentModels = new Map();
  // What a view shows and the inputs of its page model, or null for a session the picker doesn't list or an agent its
  // session doesn't have (any more).
  /**
   * @param {View} v
   * @returns {{ live: Live, inputs: Inputs } | null}
   */
  function source(v) {
    let session = { live, inputs };
    if (v.session != null) {
      const e = earlierOf(v.session);
      if (!e) return null;
      session = { live: e.live, inputs: earlierInputs(v.session, e, inputs, picker()) };
    }
    if (v.agent == null) return session;
    const t = session.inputs.agents.find((a) => a.agent.id === v.agent);
    return t ? { live: t.live, inputs: agentInputs(t, session.inputs, picker()) } : null;
  }
  /**
   * @param {View} v
   * @returns {Data | null}
   */
  const viewModel = (v) => {
    if (v.session == null && v.agent == null) return data;
    /** @returns {Data | null} */
    const build = () => { const s = source(v); return s && buildData(s.live, s.inputs).data; };
    if (v.session == null) { // a subagent of the session: built again only when what it is built from changed
      const t = inputs.agents.find((a) => a.agent.id === v.agent);
      if (!t) return null;
      let m = agentModels.get(t.agent.id);
      if (m?.live !== t.live || m.agents !== agentsSeen || m.ctx !== inputs.ctx)
        agentModels.set(t.agent.id, m = { live: t.live, agents: agentsSeen, ctx: inputs.ctx, model: build() });
      return m.model && { ...m.model, ...picker() };
    }
    const e = earlierOf(v.session);
    if (!e) return null;
    let model = e.models.get(v.agent);
    if (model === undefined) e.models.set(v.agent, model = build());
    return model && { ...model, ...picker() };
  };
  // The transcript view's rows of each transcript a page asked for, rebuilt only when it grew (or was read again) or
  // its subagents changed (a call links the agent it started). A build that changes rows a page may have (a prompt
  // counted once the reply after it came, a compaction, a link to an agent) is a new version, which records the first
  // row it changed; one that only adds rows at the end keeps the version. So a page that has the rows of a version
  // fetches again only those from the first changed since (changedSince). The transcript's name tells a page another
  // transcript (after /clear) from the same one grown.
  /** @typedef {{ live: Live, agents: string, version: number, rows: ReturnType<typeof timeline>, changes: [number, number][], known: number }} Timeline */
  /** @type {WeakMap<object, Timeline>} */
  const timelines = new WeakMap();
  const CHANGES_KEPT = 200;
  // Versions count on from the time the server started, so those of a server that replaces this one come later: its
  // pages, which keep the rows they have, fetch them all again (changedSince).
  let builds = Date.now();
  /** @param {{ live: Live, inputs: Inputs }} s */
  function timelineOf({ live: shown, inputs: { tx: shownTx, agents } }) {
    const entries = /** @type {import('./types.js').Entry[]} */ (shownTx.entries), ids = agents.map((a) => a.agent.toolUseId + ':' + a.agent.id).join('|');
    let t = timelines.get(entries);
    if (t?.live !== shown || t.agents !== ids) {
      const rows = timeline(entries, shown, startedBy(agents));
      if (!t) { const version = ++builds; t = { live: shown, agents: ids, version, rows, changes: [], known: version }; }
      else {
        const from = firstChanged(t.rows.rows, rows.rows);
        if (from < t.rows.rows.length) {
          t.changes.push([t.version = ++builds, from]);
          if (t.changes.length > CHANGES_KEPT) t.known = /** @type {[number, number]} */ (t.changes.shift())[0];
        }
        Object.assign(t, { live: shown, agents: ids, rows });
      }
      timelines.set(entries, t);
    }
    return { ...t, file: basename(/** @type {string} */ (shownTx.file), '.jsonl') };
  }
  // The first row of the build a page has (`since`) that changed: the rows' count when none did, 0 for a build this
  // timeline doesn't know (an older transcript's, one past the changes kept, or another server's).
  /**
   * @param {Timeline} t
   * @param {number} since
   */
  const changedSince = (t, since) => (since < t.known || since > t.version ? 0
    : t.changes.reduce((first, [version, from]) => (version > since ? Math.min(first, from) : first), t.rows.rows.length));
  // The subagent a call started, by the call's id, among a view's agents.
  /**
   * @param {TrackedAgent[]} agents
   * @returns {(callId: string | undefined) => string | undefined}
   */
  function startedBy(agents) {
    const ids = new Map(agents.map((t) => [t.agent.toolUseId, t.agent.id]));
    return (id) => (id ? ids.get(id) : undefined);
  }
  /** @param {URLSearchParams} q */
  const viewAt = (q) => ({ session: q.get('session') || null, agent: q.get('agent') || null });
  /** @type {NodeJS.Timeout | undefined} */
  let idle;
  /** @param {ServerResponse} res */
  const viewOf = (res) => views.get(clients.get(res) ?? MAIN);
  /** @param {ServerResponse} res */
  const send = (res) => { const v = viewOf(res); if (v) res.write('data: ' + v[0] + '\n\n'); };
  /** @param {ServerResponse} res */
  const sendDetails = (res) => { const v = viewOf(res); if (v) res.write('event: details\ndata: ' + v[1] + '\n\n'); };
  const server = createServer((req, res) => {
    // Only pages from this server: a DNS-rebinding page on another host name can't read the session.
    if (req.headers.host !== '127.0.0.1:' + port && req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    const url = new URL(/** @type {string} */ (req.url), 'http://localhost'), path = url.pathname;
    if (path === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(data, build));
    else if (path === '/summary') { // with the number of open pages, so a run doesn't open another tab
      res.writeHead(stale ? 409 : 200, { 'content-type': 'text/markdown; charset=utf-8', [OPEN_PAGES]: String(openPages()) }).end(summary(data));
    }
    else if (path === '/content') { // ?key=…: the list of a tile's items; &item=N: one of them in full; &session=, &agent=: of that view
      const q = url.searchParams, shown = source(viewAt(q));
      const items = shown ? tileItems(shown.live, q.get('key') ?? '') : [];
      const item = q.has('item') ? items[Number(q.get('item'))] : null;
      const started = startedBy(shown?.inputs.agents ?? []);
      const body = q.has('item') ? item && contentItem(item, started) : items.length && contentList(items, started);
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body || null));
    }
    else if (path === '/transcript') { // ?from=N&limit=M: a page of rows and their total, &since=V: with the first row changed
      // since version V (`changed`); &entry=N: one row in full; &q=…: the rows whose text holds it (`hits`); &session=,
      // &agent=: of that view
      const q = url.searchParams, shown = source(viewAt(q)), t = shown && timelineOf(shown);
      const from = Math.max(0, Number(q.get('from')) || 0), limit = Math.min(500, Number(q.get('limit')) || 200);
      const body = !t ? null : q.has('entry') ? t.rows.full(Number(q.get('entry')))
        : q.has('q') ? { file: t.file, version: t.version, total: t.rows.rows.length, hits: t.rows.search(q.get('q') ?? '') }
        : { file: t.file, version: t.version, total: t.rows.rows.length, rows: t.rows.rows.slice(from, from + limit),
          ...(q.has('since') && { changed: changedSince(t, Number(q.get('since'))) }) };
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    }
    else if (path === '/events') { // ?session=<id>: an earlier session's model instead of this one's; &agent=<id>: of its subagent
      const view = viewAt(url.searchParams), key = keyOf(view);
      if (!views.has(key)) { const model = viewModel(view); if (model) views.set(key, encode(model)); }
      if (!views.has(key)) return res.writeHead(404).end(); // the page goes back to the session
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('event: build\ndata: ' + JSON.stringify(build) + '\n\n'); // a page from another version reloads
      clients.set(res, key); keepAlive();
      sendDetails(res); send(res); // the page may be older than the model
      req.on('close', () => { clients.delete(res); keepAlive(); });
    }
    else if (path === '/alive') res.writeHead(204, { 'cache-control': 'no-store' }).end(); // a page whose stream dropped
    else if (path === '/ping') { lastPing = Date.now(); keepAlive(); res.writeHead(204, { 'cache-control': 'no-store' }).end(); } // a hidden page, without its stream
    else res.writeHead(404).end();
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
  let handingOver = false;
  /** @type {ChildProcess | null} */
  let successor = null; // the new server's process while it starts
  async function handOver() {
    handingOver = true;
    claimState({ handingOver: true });
    server.close();
    for (const c of clients.keys()) c.end();
    const starting = startServer(argv, port, 'inherit', { [FOLLOW_ENV]: tx.file }); // its output goes to this one's log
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
  // A page hidden for a while closes its stream and pings instead (see client.js). The browser may freeze a hidden
  // page, which stops its pings: the server waits PAUSED_IDLE_MS after the last one, so it is likely still there when
  // the page is shown again.
  // Each change in the number of open streams goes to the log: a browser allows only 6 connections to a host.
  let streamsSeen = 0, lastPing = -Infinity;
  // The open pages: their streams, and hidden pages, which ping every 3 minutes instead (PING_MS in client.js; a
  // hidden page's timers may run a minute late). Pings don't say which page sent them: those count as one.
  const PINGED_MS = 7 * 60e3;
  const openPages = () => clients.size + (Date.now() - lastPing < PINGED_MS ? 1 : 0);
  function keepAlive() {
    if (clients.size !== streamsSeen) console.error(new Date().toISOString() + ' open streams: ' + (streamsSeen = clients.size));
    clearTimeout(idle);
    if (!clients.size) idle = setTimeout(() => { rmSync(contextPath(), { force: true }); shutdown(); }, Math.max(IDLE_MS, lastPing + PAUSED_IDLE_MS - Date.now()));
  }
  // The transcript to show: after /clear, the newest one the chain leads to. When that session already started a
  // server of its own, this one stops following and keeps its pages until they close.
  const currentTranscript = transcriptChain(Date.now(), headOf);
  let following = true;
  function nextTranscript() {
    if (!following) return tx.file;
    const file = currentTranscript(tx.file);
    if (file !== tx.file && readState(stateOf(file))) { following = false; return tx.file; }
    return file;
  }
  // Each poll reads the new complete lines; another transcript, or one that was rewritten, is read from the start.
  // The subagents' transcripts are read the same way (trackAgents); a change to any of them rebuilds the models.
  /** @param {TrackedAgent[]} agents */
  const agentsKey = (agents) => agents.map((t) => [t.agent.id, t.agent.name, t.agent.finished, t.tx.offset].join(':')).join('|');
  let agentsSeen = agentsKey(inputs.agents);
  function update() {
    const file = nextTranscript(), switched = file !== tx.file;
    let changed;
    try { changed = readMore(tx, file); } catch { return; } // it may be mid-rename; the next poll retries
    if (switched) { releaseState(); statePath = stateOf(file); claimState(); } // --serve in the new session finds this server
    if (changed) live = liveSession(tx.entries);
    inputs.agents = trackAgents(tx.file);
    const agentsNow = agentsKey(inputs.agents), sessions = earlierSessions(tx.file);
    if (!changed && agentsNow === agentsSeen && sessions === inputs.sessions) return;
    agentsSeen = agentsNow; inputs.sessions = sessions;
    publish();
  }
  // Rebuilds the page model of every view a page shows and pushes what changed; views and earlier sessions no page
  // shows are dropped. The streams of a view that is gone (an agent the session no longer has, a session no longer
  // listed) end: the page reconnects, gets a 404 and goes back to the session.
  function publish() {
    ({ data, restart: stale } = buildData(live, inputs));
    const shown = new Set([MAIN, ...clients.values()]);
    for (const key of views.keys()) if (!shown.has(key)) views.delete(key);
    const sessionsShown = new Set([...shown].map((key) => viewAtKey(key).session));
    for (const id of earlier.keys()) if (!sessionsShown.has(id)) earlier.delete(id);
    for (const id of agentModels.keys()) if (!shown.has(keyOf({ session: null, agent: id }))) agentModels.delete(id);
    for (const key of shown) {
      const model = viewModel(viewAtKey(key)), before = views.get(key);
      if (!model) {
        views.delete(key);
        for (const [res, at] of clients) if (at === key) { clients.delete(res); res.end(); }
        keepAlive();
        continue;
      }
      const [next, nextDetails] = encode(model);
      views.set(key, [next, nextDetails]);
      for (const [res, at] of clients) {
        if (at !== key) continue;
        if (nextDetails !== before?.[1]) sendDetails(res);
        if (next !== before?.[0]) send(res);
      }
    }
  }
  // `claude -p /context` can run before a slow MCP server connects, leaving its sizes estimated (≈). While a server is
  // missing, run it again in the background a few times, and take a run that lists every server the current one does
  // and more of the missing ones. Some servers never connect for `claude -p`, so it stops after RECHECKS tries, and
  // remembers the servers still missing next to the state file (which stopping a server removes): a new server of the
  // session that misses the same ones skips the rechecks. That expires after RECHECK_TTL, as a server may connect later.
  async function recheckContext() {
    const RECHECKS = 2, RECHECK_TTL = 60 * 60 * 1000 /* 1 hour */, waitMs = Number(process.env[RECHECK_ENV]) || 20e3;
    const path = besideState(statePath, '.rechecked.json'), missing = () => JSON.stringify(missingServers(live, inputs).sort());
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
  /** @param {Partial<ServerState>} [extra] */
  const claimState = (extra) => { writeFileSync(statePath, JSON.stringify({ pid: process.pid, url, key, ...extra })); saveContext(); };
  // The `claude -p /context` output, for the servers that replace this one (under the session it follows now). Written
  // whole, through a rename, as the next server may read it meanwhile.
  function saveContext() { if (inputs.fresh) { writeFileSync(contextPath() + '.tmp', md); renameSync(contextPath() + '.tmp', contextPath()); } }
  const releaseState = () => { if (readState(statePath)?.pid === process.pid) rmSync(statePath, { force: true }); };
  function shutdown() {
    successor?.kill(); // stopped while handing over: the run that stopped it starts the next server
    for (const c of clients.keys()) c.end();
    server.close();
    releaseState();
    process.exit(0);
  }
  // The port of the server this one replaced, if it is still free, so the open page's event stream reconnects.
  /** @param {number} p */
  const listen = (p) => /** @type {Promise<void>} */ (new Promise((r, j) => server.once('error', j).listen(p, '127.0.0.1', () => { server.off('error', j); r(); })));
  // The server it replaced may hold it for a moment after its SIGTERM; when it is taken for longer, any free port.
  const wanted = Number(process.env[PORT_ENV]) || 0;
  for (const end = Date.now() + 3000; ;) {
    const e = await listen(wanted).then(() => null, (e) => e);
    if (!e) break;
    if (!wanted) throw e;
    if (e.code !== 'EADDRINUSE' || Date.now() > end) { await listen(0); break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const url = 'http://127.0.0.1:' + port + '/';
  setInterval(() => { update(); checkScript(); }, POLL_MS);
  setInterval(() => clients.forEach((_, c) => c.write(': ping\n\n')), HEARTBEAT_MS).unref();
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);
  keepAlive();
  claimState();
  /** @type {NonNullable<typeof process.send>} */ (process.send)({ url, summary: summary(data), warnings }); // started with an IPC channel
  process.disconnect();
  recheckContext();
}
