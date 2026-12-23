// The live server (--serve).
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { agentTracker, readEarlier } from './agents.ts';
import { FOLLOW_ENV, IDLE_ENV, OPEN_PAGES, PAUSED_IDLE_ENV, PORT_ENV, besideState, readState, startServer, statePathOf } from './instance.ts';
import { summary } from './summary.ts';
import { page } from './page.ts';
import { firstChanged } from './timeline-diff.ts';
import { readMore, readTranscript } from './jsonl.ts';
import { sourceHash, sourceStamp } from './version.ts';
import type { ChildProcess } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { Data, Picker, ServeStart, ServedTx, ServerState, SessionView, Timeline as Rows, TrackedAgent, ViewInputs } from './types.d.ts';
// a view a page shows: an earlier session's (or the current one's: null), or one of its subagents' (or none: null)
export type View = { session: string | null, agent: string | null };

// Serves the page at /, pushes the page model at /events (SSE) whenever the transcript changes, and the summary at
// /summary. Each poll reads new complete transcript lines and asks the selected provider to rebuild the model.
// The server owns the launcher’s session, optional baseline, state file and version from here on. It stops when
// no page has been open for a while.
export async function serve<T, I extends ViewInputs<T>>({ provider, session, live, baseline, inputs, trackAgents, statePath, key, argv, version: { dir: scriptDir, stamp: buildStamp, hash: build } }: ServeStart<T,I>) {
  const tx = (inputs.tx as ServedTx), contextPath = () => besideState(statePath, '.context.json');
  const IDLE_MS = Number(process.env[IDLE_ENV]) || 10 * 60e3, PAUSED_IDLE_MS = Number(process.env[PAUSED_IDLE_ENV]) || 2 * 3600e3;
  const POLL_MS = 1000, HEARTBEAT_MS = 20e3;
  // Started by a handover after /clear: show the transcript the old server showed, under that session's state.
  const follow = process.env[FOLLOW_ENV];
  const followed = follow && follow !== tx.file ? provider.handover?.(follow) : null;
  if (followed) {
    session = followed; readTranscript(tx, session.file); statePath = statePathOf(session.id, session.provider);
    live = provider.analyze(tx.entries); inputs.agents = trackAgents(session);
  }
  // Each page's event stream, and the key of the view it shows (see /events, keyOf).
  const clients: Map<ServerResponse, string> = new Map();
  // The project's sessions, for the picker; refreshed as sessions open, close or write transcripts.
  inputs.sessions = provider.listSessions(session);
  // The details barely change during a session but are the bulk of the model: they go out as their own event, only
  // when they change. A model built once (an earlier session's, a subagent's that didn't change) keeps its details,
  // which are encoded once.
  const detailsJson: WeakMap<object, string> = new WeakMap();
  const encode = ({ details, ...rest }: Data): [string, string] => {
    let json = detailsJson.get(details);
    if (json === undefined) detailsJson.set(details, json = JSON.stringify(details));
    return [JSON.stringify(rest), json];
  };
  // If the provider reports that a new server would repair a stale model, /summary answers
  // 409 and the next run starts one.
  let { data, warnings, restart: stale } = provider.buildData(live, inputs), port = 0;
  // The encoded model of each view a page shows, by its key: the session's, and each other one while a page shows it.
  const keyOf = (v: View) => JSON.stringify([v.session, v.agent]);
  const viewAtKey = (key: string): View => { const [session, agent] = JSON.parse(key); return { session, agent }; };
  const MAIN = keyOf({ session: null, agent: null });
  // The internal null key follows /clear; every model sent to the browser identifies its actual session.
  const identify = (model: Data): Data => ({ ...model, currentSession: session.id, session: model.session ?? session.id });
  const views: Map<string, [string, string]> = new Map([[MAIN, encode(identify(data))]]);
  // Other sessions selected by pages, with cached models of their views (null: a missing agent).
  // Historical sessions are snapshots; open sessions invalidate models as their transcripts change.
  const earlier: Map<string, SessionView<T> & { models: Map<string | null, Data | null>, track: (session: import('./types.d.ts').SessionRef) => TrackedAgent<T>[], open: boolean }> = new Map();
  function earlierOf(id: string) {
    const option = inputs.sessions?.find((s) => s.id === id);
    if (!option) return null;
    let e = earlier.get(id);
    if (!e) {
      try {
        const ref = provider.findSession(id, session);
        if (!ref) return null;
        const track = agentTracker(provider);
        e = { ...readEarlier(provider, ref, track), track, open: !!option.open, models: new Map() };
      } catch { return null; }
      earlier.set(id, e);
    }
    return e;
  }
  const picker = (): Picker => ({ main: data.main, agents: data.agents, sessions: data.sessions });
  // The page model of each subagent of the session a page shows, with what it was built from: the agent's transcript
  // (`live`) and the session's agents (agentsKey: its sidebar lists them). The picker in it is the
  // session's, as it is now.
  const agentModels: Map<string, { live: T, agents: string, model: Data | null }> = new Map();
  // What a view shows and the inputs of its page model, or null for a session the picker doesn't list or an agent its
  // session doesn't have (any more).
  function source(v: View): { live: T, inputs: I } | null {
    let shown = { live, inputs };
    if (v.session != null) {
      const e = earlierOf(v.session);
      if (!e) return null;
      shown = { live: e.live, inputs: provider.earlierInputs(v.session, e, inputs, picker()) };
    }
    if (v.agent == null) return shown;
    const t = shown.inputs.agents.find((a) => a.agent.id === v.agent);
    return t ? { live: t.live, inputs: provider.agentInputs(t, shown.inputs, picker()) } : null;
  }
  const viewModel = (v: View): Data | null => {
    if (v.session == null && v.agent == null) return data;
    const build = (): Data | null => { const s = source(v); return s && provider.buildData(s.live, s.inputs).data; };
    if (v.session == null) { // a subagent of the session: built again only when what it is built from changed
      const t = inputs.agents.find((a) => a.agent.id === v.agent);
      if (!t) return null;
      let m = agentModels.get(t.agent.id);
      if (m?.live !== t.live || m.agents !== agentsSeen)
        agentModels.set(t.agent.id, m = { live: t.live, agents: agentsSeen, model: build() });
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
  type Timeline = { live: T, agents: string, version: number, rows: Rows, changes: [number, number][], known: number };
  const timelines: WeakMap<object, Timeline> = new WeakMap();
  const CHANGES_KEPT = 200;
  // Versions count on from the time the server started, so those of a server that replaces this one come later: its
  // pages, which keep the rows they have, fetch them all again (changedSince).
  let builds = Date.now();
  function timelineOf({ live: shown, inputs: { tx: shownTx, agents } }: { live: T, inputs: I }) {
    const entries = (shownTx.entries as import('./types.d.ts').Entry[]), ids = agents.map((a) => a.agent.toolUseId + ':' + a.agent.id).join('|');
    let t = timelines.get(entries);
    if (t?.live !== shown || t.agents !== ids) {
      const rows = provider.timeline(entries, shown, startedBy(agents));
      if (!t) { const version = ++builds; t = { live: shown, agents: ids, version, rows, changes: [], known: version }; }
      else {
        const from = firstChanged(t.rows.rows, rows.rows);
        if (from < t.rows.rows.length) {
          t.changes.push([t.version = ++builds, from]);
          if (t.changes.length > CHANGES_KEPT) t.known = (t.changes.shift() as [number, number])[0];
        }
        Object.assign(t, { live: shown, agents: ids, rows });
      }
      timelines.set(entries, t);
    }
    return { ...t, file: basename((shownTx.file as string), '.jsonl') };
  }
  // The first row of the build a page has (`since`) that changed: the rows' count when none did, 0 for a build this
  // timeline doesn't know (an older transcript's, one past the changes kept, or another server's).
  const changedSince = (t: Timeline, since: number) => (since < t.known || since > t.version ? 0
    : t.changes.reduce((first, [version, from]) => (version > since ? Math.min(first, from) : first), t.rows.rows.length));
  // The subagent a call started, by the call's id, among a view's agents.
  function startedBy(agents: TrackedAgent<T>[]): (callId: string | undefined) => string | undefined {
    const ids = new Map(agents.map((t) => [t.agent.toolUseId, t.agent.id]));
    return (id) => (id ? ids.get(id) : undefined);
  }
  const viewAt = (q: URLSearchParams) => ({ session: q.get('session') === session.id ? null : q.get('session') || null, agent: q.get('agent') || null });
  let idle: NodeJS.Timeout | undefined;
  const viewOf = (res: ServerResponse) => views.get(clients.get(res) ?? MAIN);
  const send = (res: ServerResponse) => { const v = viewOf(res); if (v) res.write('data: ' + v[0] + '\n\n'); };
  const sendDetails = (res: ServerResponse) => { const v = viewOf(res); if (v) res.write('event: details\ndata: ' + v[1] + '\n\n'); };
  const server = createServer((req, res) => {
    // Only pages from this server: a DNS-rebinding page on another host name can't read the session.
    if (req.headers.host !== '127.0.0.1:' + port && req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    const url = new URL((req.url as string), 'http://localhost'), path = url.pathname;
    if (path === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(identify(data), build));
    else if (path === '/summary') { // with the number of open pages, so a run doesn't open another tab
      res.writeHead(stale ? 409 : 200, { 'content-type': 'text/markdown; charset=utf-8', [OPEN_PAGES]: String(openPages()) }).end(summary(data));
    }
    else if (path === '/content') { // ?key=…: the list of a tile's items; &item=N: one of them in full; &session=, &agent=: of that view
      const q = url.searchParams, shown = source(viewAt(q));
      const key = q.get('key') ?? '', item = q.has('item') ? Number(q.get('item')) : null;
      let body = shown && provider.content(shown.live, key, item, startedBy(shown.inputs.agents));
      if (shown && Array.isArray(body)) {
        const timeline = timelineOf(shown).rows;
        body = body.map((row) => {
          const links = [...new Set(timeline.contentSectionEntries(key, row.i).filter((i) => i != null))].map((entry) => {
            const r = timeline.rows[entry];
            return { entry, line: r.line };
          });
          return { ...row, ...links[0], ...(links.length > 1 && { links }) };
        });
      } else if (shown && body && !Array.isArray(body) && item != null) {
        const timeline = timelineOf(shown).rows, entries = timeline.contentSectionEntries(key, item);
        body = { ...body, sections: body.sections.map((section, i) => {
          const entry = entries[i], row = entry == null ? undefined : timeline.rows[entry];
          return row ? { ...section, source: { entry: row.i, line: row.line, time: row.time, error: row.error } } : section;
        }) };
      }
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
    else if (path === '/events') { // ?session=<id>: the session's model; &agent=<id>: of its subagent
      const view = viewAt(url.searchParams), key = keyOf(view);
      if (!views.has(key)) { const model = viewModel(view); if (model) views.set(key, encode(identify(model))); }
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
  let successor: ChildProcess | null = null; // the new server's process while it starts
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
  // The provider can follow a conversation to a successor. If the successor already has its own server, this one
  // keeps serving its original view until the pages close.
  let following = true;
  function nextTranscript() {
    if (!following) return session;
    const next = provider.follow?.(session) ?? session;
    if (next.id !== session.id && readState(statePathOf(next.id, next.provider))) { following = false; return session; }
    return next;
  }
  // Each poll reads the new complete lines; another transcript, or one that was rewritten, is read from the start.
  // The subagents' transcripts are read the same way (trackAgents); a change to any of them rebuilds the models.
  const agentsKey = (agents: TrackedAgent<T>[]) => agents.map((t) => JSON.stringify([t.agent, t.tx.revision])).join('|');
  let agentsSeen = agentsKey(inputs.agents);
  function update() {
    const next = nextTranscript(), switched = next.file !== tx.file;
    let changed;
    try { changed = readMore(tx, next.file); } catch { return; } // it may be mid-rename; the next poll retries
    session = next;
    if (switched) { releaseState(); statePath = statePathOf(session.id, session.provider); claimState(); } // --serve in the new session finds this server
    if (changed) live = provider.analyze(tx.entries);
    inputs.agents = trackAgents(session);
    const agentsNow = agentsKey(inputs.agents), sessions = provider.listSessions(session);
    let otherChanged = false;
    for (const [id, e] of earlier) {
      const open = !!sessions.find(s => s.id === id)?.open;
      if (!open && !e.open) continue;
      const before = agentsKey(e.agents);
      try {
        // A resumed Codex thread may have moved out of the archive.
        if (open !== e.open || !existsSync(e.session.file)) e.session = provider.findSession(id, session) ?? e.session;
        const grew = readMore(e.tx, e.session.file);
        if (grew) e.live = provider.analyze(e.tx.entries);
        e.agents = e.track(e.session);
        if (grew || before !== agentsKey(e.agents) || e.open !== open) {
          e.models.clear(); otherChanged = true;
        }
        e.open = open;
      } catch {} // retry when the transcript is available again
    }
    if (!otherChanged && !changed && agentsNow === agentsSeen && (sessions === inputs.sessions || JSON.stringify(sessions) === JSON.stringify(inputs.sessions))) return;
    agentsSeen = agentsNow; inputs.sessions = sessions;
    publish();
  }
  // Rebuilds the page model of every view a page shows and pushes what changed; views and earlier sessions no page
  // shows are dropped. The streams of a view that is gone (an agent the session no longer has, a session no longer
  // listed) end: the page reconnects, gets a 404 and goes back to the session.
  function publish() {
    ({ data, restart: stale } = provider.buildData(live, inputs));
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
      const [next, nextDetails] = encode(identify(model));
      views.set(key, [next, nextDetails]);
      for (const [res, at] of clients) {
        if (at !== key) continue;
        if (nextDetails !== before?.[1]) sendDetails(res);
        if (next !== before?.[0]) send(res);
      }
    }
  }
  // The state file that makes --serve in the session find this server; another server may have replaced it.
  const claimState = (extra?: Partial<ServerState>) => { writeFileSync(statePath, JSON.stringify({ pid: process.pid, url, key, ...extra })); baseline?.save(statePath); };
  const releaseState = () => { if (readState(statePath)?.pid === process.pid) rmSync(statePath, { force: true }); };
  function shutdown() {
    successor?.kill(); // stopped while handing over: the run that stopped it starts the next server
    for (const c of clients.keys()) c.end();
    server.close();
    releaseState();
    process.exit(0);
  }
  // The port of the server this one replaced, if it is still free, so the open page's event stream reconnects.
  const listen = (p: number) => (new Promise((r, j) => server.once('error', j).listen(p, '127.0.0.1', () => { server.off('error', j); r(); })) as Promise<void>);
  // The server it replaced may hold it for a moment after its SIGTERM; when it is taken for longer, any free port.
  const wanted = Number(process.env[PORT_ENV]) || 0;
  for (const end = Date.now() + 3000; ;) {
    const e = await listen(wanted).then(() => null, (e) => e);
    if (!e) break;
    if (!wanted) throw e;
    if (e.code !== 'EADDRINUSE' || Date.now() > end) { await listen(0); break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  port = (server.address() as import('node:net').AddressInfo).port;
  const url = 'http://127.0.0.1:' + port + '/';
  setInterval(() => { update(); checkScript(); }, POLL_MS);
  setInterval(() => clients.forEach((_, c) => c.write(': ping\n\n')), HEARTBEAT_MS).unref();
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);
  keepAlive();
  claimState();
  (process.send as NonNullable<typeof process.send>)({ url, summary: summary(data), warnings }); // started with an IPC channel
  process.disconnect();
  baseline?.recheck({ statePath: () => statePath, current: () => ({ live, inputs }), handingOver: () => handingOver,
    publish: () => { agentModels.clear(); publish(); } });
}
