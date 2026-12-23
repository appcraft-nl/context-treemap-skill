// The views the live server serves beside the session's page model: each subagent's, the project's earlier sessions
// and their subagents, the transcript as rows, and the content behind each tile. Sandboxed as in serve.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { content, fixtureDir, get, line, nodesWithContent, sandbox, subscribe, SUMMARY, tokens, until, within } from '../test-support/serve-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// Subagents write transcripts of their own under <session>/subagents/; the page lists them and can show each one.
test('--serve lists subagents as they start, and serves each one\'s own model and content', async (t) => {
  const { dir, transcript, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    assert.deepEqual((await events.next()).agents, []);
    // The Agent call that starts it.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm9', role: 'assistant', content: [{ type: 'tool_use', id: 'tu-agent', name: 'Agent',
      input: { description: 'Review lint setup', prompt: 'Review the lint setup.' } }], usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 20 } } })
      + line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-agent', content: 'Async agent launched.' }] } }));
    await events.next();
    assert.equal((await get(url + 'events?agent=a1')).status, 404, 'no such agent yet');

    // An agent starts: its transcript and meta appear next to the session's.
    const agents = join(dir, 'fixture-exact', 'subagents'), from = join(fixtureDir, 'fixture-request', 'subagents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'agent-a1.meta.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(from, 'agent-a1.meta.json'), 'utf8')), toolUseId: 'tu-agent' }));
    const agentFile = join(agents, 'agent-a1.jsonl'), lines = readFileSync(join(from, 'agent-a1.jsonl'), 'utf8').split('\n').filter(Boolean);
    writeFileSync(agentFile, lines.slice(0, -1).join('\n') + '\n'); // its last reply is still to come
    const listed = await events.next();
    assert.deepEqual(listed.agents.map((a) => [a.id, a.name]), [['a1', 'lint-review']]);
    assert.deepEqual(listed.sidebar.find((s) => s.title === 'Subagents').rows.map((r) => r.agent), ['a1']);

    // The agent's own view: its window, its start split, the header names it; the session's history is left out.
    const agent = subscribe(url + 'events?agent=a1');
    const first = await agent.next();
    assert.equal(first.agent, 'a1');
    assert.match(first.usage, /^12k \//);
    assert.ok(!first.header.some((h) => h.includes('lint-review')), 'the picker names the agent: ' + first.header.join(' | '));
    assert.equal(first.main.usage, listed.main.usage, 'the picker\'s main entry as the session\'s page has it');
    assert.match(first.asOf, /^exact, last reply at /);
    t.assert.snapshot(first.header); // golden: an agent's header
    assert.ok(first.nodes.some((n) => n.name === 'System prompt'), 'the agent\'s start split');
    // Only what describes the agent: not the session's MCP servers, deferred tools or skills from its /context.
    assert.ok(!first.nodes.some((n) => n.deferred), first.nodes.map((n) => n.name).join(', '));
    assert.deepEqual(first.sidebar.map((s) => s.title), ['Categories', 'Not in context', 'Messages', 'Subagents']);
    assert.ok(agent.details['tool:Read'], 'the agent\'s own tool details');
    // Content comes from the agent's transcript.
    const calls = await get(url + 'content?agent=a1&key=' + encodeURIComponent('calls:Read'));
    assert.equal(calls.status, 200);
    assert.match(JSON.parse(calls.body)[0].summary, /^\.eslintrc\.json/);
    assert.equal((await get(url + 'content?agent=nope&key=calls:Read')).status, 404);
    // In the session, the Agent call names the agent it started, in the list and in full.
    const [started] = (await content(url, 'calls:Agent')).body;
    assert.equal(started.agent, 'a1');
    assert.equal((await content(url, 'calls:Agent', started.i)).body.agent, 'a1');

    // Its next reply reaches the agent's page, and the session's page sees its new size.
    appendFileSync(agentFile, lines.at(-1) + '\n');
    assert.match((await agent.next()).usage, /^13k \//);
    assert.equal((await events.next()).agents[0].usage, '13k (6%)');
    // The session grows and the agent doesn't: the agent's page still gets the picker's new main entry.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm10', role: 'assistant', content: [{ type: 'text', text: 'Waiting.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    const grown = await events.next(), same = await agent.next();
    assert.notEqual(grown.main.usage, listed.main.usage);
    assert.equal(same.main.usage, grown.main.usage);
    assert.match(same.usage, /^13k \//, 'the agent as it was');

    // The agent starts one of its own: its Agent call names the nested agent, which is listed under it.
    const sidechain = { isSidechain: true, agentId: 'a1', sessionId: 'fixture-request', timestamp: '2026-01-15T09:01:30.000Z' };
    appendFileSync(agentFile, line({ ...sidechain, type: 'assistant', message: { id: 'am3', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'atu-nested', name: 'Agent', input: { description: 'Reply nested', prompt: 'Reply with: nested!' } }],
      usage: { input_tokens: 10, cache_read_input_tokens: 12600, cache_creation_input_tokens: 0, output_tokens: 20 } } }));
    await agent.next();
    for (const f of ['agent-a2.meta.json', 'agent-a2.jsonl']) writeFileSync(join(agents, f), readFileSync(join(from, f)));
    let nested;
    do nested = await events.next(); while (nested.agents.length < 2);
    assert.deepEqual(nested.agents.map((a) => [a.id, a.parent ?? null, a.depth]), [['a1', null, 1], ['a2', 'a1', 2]]);
    const [inAgent] = JSON.parse((await get(url + 'content?agent=a1&key=' + encodeURIComponent('calls:Agent'))).body);
    assert.equal(inAgent.agent, 'a2');
    agent.close(); events.close();
  } finally {
    cleanup();
  }
});

// Copies the fixture agent a1 into the sandbox session as agent `id`, with only the transcript lines `keep` picks.
const fixtureAgent = (dir, id, keep = () => true) => {
  const agents = join(dir, 'fixture-exact', 'subagents'), from = join(fixtureDir, 'fixture-request', 'subagents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'agent-' + id + '.meta.json'), readFileSync(join(from, 'agent-a1.meta.json')));
  const lines = readFileSync(join(from, 'agent-a1.jsonl'), 'utf8').split('\n').filter(Boolean);
  writeFileSync(join(agents, 'agent-' + id + '.jsonl'), lines.filter((l, i) => keep(JSON.parse(l), i)).join('\n') + '\n');
  return agents;
};
test('a subagent that is gone ends its page\'s stream, and its view is not served any more', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    const agents = fixtureAgent(dir, 'a1');
    while (!(await events.next()).agents.length);
    const agent = subscribe(url + 'events?agent=a1');
    await agent.next();
    rmSync(agents, { recursive: true }); // as after /clear: the session followed now has no such agent
    while ((await events.next()).agents.length);
    await within(agent.ended, 4000, 'the agent\'s stream did not end');
    assert.equal((await get(url + 'events?agent=a1')).status, 404, 'a reconnecting page goes back to the session');
    events.close();
  } finally {
    cleanup();
  }
});

// Without a recorded first request (none sent yet, or an older Claude Code), an agent's start is not the session's.
test('an agent without a recorded first request shows only its own context, not the session\'s start categories', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    fixtureAgent(dir, 'a1', (o, i) => i === 0); // only its prompt: no reply yet, estimated
    fixtureAgent(dir, 'a3', (o) => !o.type.startsWith('api-request')); // replies, but no request records: exact
    let listed;
    do listed = await events.next(); while (listed.agents.length < 2);
    const own = new Set(['Messages', 'At start', 'Tools loaded this session', 'Free space', 'Autocompact buffer']);
    for (const id of ['a1', 'a3']) {
      const sub = subscribe(url + 'events?agent=' + id), model = await sub.next();
      sub.close();
      const names = model.nodes.map((n) => n.name);
      assert.deepEqual(names.filter((n) => !own.has(n)), [], id + ': ' + names.join(', '));
      const size = listed.agents.find((a) => a.id === id).usage.split(' (')[0];
      assert.equal(model.usage.split(' / ')[0], size, id + ': the treemap\'s total is the size the picker gives');
    }
    const exact = subscribe(url + 'events?agent=a3'), a3 = await exact.next();
    exact.close();
    assert.equal(a3.nodes.find((n) => n.name === 'At start')?.value, 12000, 'the context at its first reply, as one tile');
    events.close();
  } finally {
    cleanup();
  }
});

// The session's skill listing names where a skill comes from; an agent that calls the skill shows that as well, though
// its sidebar leaves the session's skills out.
test('a skill an agent calls shows where it comes from, as in the session', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    cpSync(join(here, 'fixtures', 'skills'), join(dir, '..', '..', 'skills'), { recursive: true }); // the user's skills
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    await events.next();
    const agents = fixtureAgent(dir, 'a1');
    const sidechain = { isSidechain: true, agentId: 'a1', sessionId: 'fixture-request', timestamp: '2026-01-15T09:01:30.000Z' };
    appendFileSync(join(agents, 'agent-a1.jsonl'), line({ ...sidechain, type: 'assistant', message: { id: 'am3', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'atu-skill', name: 'Skill', input: { skill: 'demo-skill' } }],
      usage: { input_tokens: 10, cache_read_input_tokens: 12600, cache_creation_input_tokens: 0, output_tokens: 20 } } })
      + line({ ...sidechain, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'atu-skill', content: [{ type: 'text', text: 'Launching skill: demo-skill' }] }] } }));
    while (!(await events.next()).agents.length);
    const source = events.details['skill:demo-skill']?.source;
    assert.ok(source, 'the session lists demo-skill with its source');
    const agent = subscribe(url + 'events?agent=a1'), model = await agent.next();
    agent.close(); events.close();
    assert.equal(agent.details['skill:demo-skill']?.source, source);
    assert.ok(!model.sidebar.some((s) => s.title === 'Heaviest skills'), model.sidebar.map((s) => s.title).join(', '));
  } finally {
    cleanup();
  }
});

// The project's other transcripts are earlier sessions: the picker lists them, and each is served from its transcript
// with its own subagents, but never as the current session.
test('--serve lists the project\'s earlier sessions and serves each one, with its subagents', async () => {
  const { dir, cli, cleanup } = sandbox();
  try {
    copyFileSync(join(fixtureDir, 'fixture-request.jsonl'), join(dir, 'fixture-request.jsonl'));
    cpSync(join(fixtureDir, 'fixture-request'), join(dir, 'fixture-request'), { recursive: true });
    copyFileSync(join(fixtureDir, 'fixture-estimate.jsonl'), join(dir, 'fixture-estimate.jsonl'));
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const events = subscribe(url + 'events');
    const main = await events.next();
    assert.equal(main.session, null);
    assert.deepEqual(main.sessions.map((s) => s.id).sort(), ['fixture-estimate', 'fixture-request'], 'the current session is not listed');
    const request = main.sessions.find((s) => s.id === 'fixture-request');
    assert.ok(request.prompt && request.time, JSON.stringify(request));
    assert.deepEqual(request.agents.map((a) => [a.id, a.depth]), [['a1', 1], ['a2', 2]]);

    // An earlier session: its own start split, its own subagents, the picker as the current session's page has it.
    const earlier = subscribe(url + 'events?session=fixture-request'), model = await earlier.next();
    earlier.close();
    assert.equal(model.session, 'fixture-request');
    assert.equal(model.agent, null);
    assert.deepEqual(model.sessions, main.sessions);
    assert.deepEqual(model.main, main.main);
    assert.ok(!model.header.includes('earlier session, not live'));
    assert.ok(model.nodes.some((n) => n.name === 'System prompt'), 'the start split from its recorded first request');
    assert.deepEqual(model.sidebar.find((s) => s.title === 'Subagents').rows.map((r) => r.agent), ['a1', 'a2']);
    const calls = await get(url + 'content?session=fixture-request&key=' + encodeURIComponent('bucket:Your messages & commands'));
    assert.equal(calls.status, 200);
    assert.ok(JSON.parse(calls.body).length);

    // One of its subagents.
    const agent = subscribe(url + 'events?session=fixture-request&agent=a1'), agentModel = await agent.next();
    agent.close();
    assert.equal(agentModel.session, 'fixture-request');
    assert.equal(agentModel.agent, 'a1');
    assert.ok(!agentModel.header.includes('earlier session, not live'));
    assert.match(agentModel.usage, /^13k \//);
    assert.equal((await get(url + 'content?session=fixture-request&agent=a1&key=' + encodeURIComponent('calls:Read'))).status, 200);

    // Without a recorded first request: one "At start" tile, none of the current session's /context categories.
    const est = subscribe(url + 'events?session=fixture-estimate'), estModel = await est.next();
    est.close();
    const own = new Set(['Messages', 'At start', 'Tools loaded this session', 'Free space', 'Autocompact buffer']);
    assert.deepEqual(estModel.nodes.map((n) => n.name).filter((n) => !own.has(n)), []);

    for (const q of ['session=nope', 'session=fixture-exact', 'session=..%2Ffixture-exact', 'session=fixture-request&agent=nope'])
      assert.equal((await get(url + 'events?' + q)).status, 404, q);
    assert.equal((await get(url + 'content?session=nope&key=calls:Read')).status, 404);
    events.close();
  } finally {
    cleanup();
  }
});

// The transcript view: every entry in order, a page at a time, one row in full, a subagent's own; the rows grow with the
// transcript.
test('--serve serves the transcript as rows, in pages, in full, and per subagent', async () => {
  const { dir, transcript, cli, cleanup } = sandbox();
  try {
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    const json = async (q) => { const r = await get(url + 'transcript?' + q); return { status: r.status, body: JSON.parse(r.body) }; };
    const all = (await json('from=0&limit=500')).body;
    assert.equal(all.total, all.rows.length);
    assert.equal(all.file, 'fixture-exact', 'the transcript the rows are of');
    assert.equal((await json('from=0')).body.version, all.version, 'not rebuilt while the transcript stays the same');
    const page = (await json('from=5&limit=3')).body;
    assert.equal(page.total, all.total);
    assert.deepEqual(page.rows, all.rows.slice(5, 8));
    const call = all.rows.find((r) => r.kind === 'call' && r.key);
    const full = (await json('entry=' + call.i)).body;
    assert.equal(full.sections[0].label, 'Input');
    assert.equal(full.summary, call.summary);
    assert.equal((await json('entry=' + all.total)).status, 404);
    assert.equal((await json('entry=x')).status, 404);

    // A new reply is a new row at the end.
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm7', role: 'assistant', content: [{ type: 'text', text: 'One more.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 30090, cache_creation_input_tokens: 0, output_tokens: 60 } } }));
    let grown;
    await until(async () => (grown = (await json('from=0')).body).total === all.total + 1);
    assert.equal(grown.rows.at(-1).summary, 'One more.');
    assert.equal(grown.version, all.version, 'rows added at the end change none the page has');
    assert.equal((await json('from=0&since=' + all.version)).body.changed, grown.total, 'none changed since');
    // A prompt is sized ≈ until the reply after it says what it added: that changes a row the page may have.
    appendFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'And one more?' } }));
    await until(async () => (grown = (await json('from=0')).body).total === all.total + 2);
    const prompt = grown.total - 1;
    assert.equal(grown.rows[prompt].key, undefined, 'not counted yet');
    appendFileSync(transcript, line({ type: 'assistant', message: { id: 'm8', role: 'assistant', content: [{ type: 'text', text: 'Sure.' }],
      usage: { input_tokens: 10, cache_read_input_tokens: 30200, cache_creation_input_tokens: 0, output_tokens: 5 } } }));
    let counted;
    await until(async () => (counted = (await json('from=0&since=' + grown.version)).body).total === all.total + 3);
    assert.ok(counted.rows[prompt].key, 'counted now');
    assert.notEqual(counted.version, grown.version, 'a row the page has changed');
    assert.equal(counted.changed, prompt, 'the first row that changed');
    assert.equal((await json('from=0&since=' + all.version)).body.changed, prompt, 'since an older build, too');
    assert.equal((await json('from=0&since=-1')).body.changed, 0, 'a build it no longer knows: every row');
    assert.equal((await json('from=0')).body.changed, undefined, 'only when asked');
    grown = counted;
    // Search: the rows whose text holds the query, of the build the page has.
    const found = (await json('q=one%20MORE')).body;
    assert.deepEqual(found.hits, [prompt - 1, prompt], 'the reply and the prompt after it');
    assert.equal(found.version, grown.version);
    assert.deepEqual((await json('q=')).body.hits, []);

    fixtureAgent(dir, 'a1');
    let agent;
    await until(async () => (agent = await json('agent=a1')).status === 200);
    assert.ok(agent.body.rows.some((r) => r.kind === 'call' && r.tool === 'Read'), 'the agent\'s own transcript');
    assert.equal((await json('agent=nope')).status, 404);
    assert.equal((await json('session=nope')).status, 404);
  } finally {
    cleanup();
  }
});

// Each fixture session on one live server: what the dialog lists for a tile agrees with how the split counted it.
// `summaryAt`: the only content key that lists the compaction summary. Without usage figures it is one of your
// messages; with a recorded first request it is its own category; with usage figures but no recorded request it is
// part of the baseline ("Other at start"), which lists nothing.
const SESSIONS = {
  'fixture-exact': { summaryAt: [], skill: 'demo-skill' },
  'fixture-estimate': { summaryAt: ['bucket:Your messages & commands'] },
  'fixture-request': { summaryAt: ['start:Compaction summary'] },
};
for (const [session, { summaryAt, skill }] of Object.entries(SESSIONS)) {
  test('the content view lists what each tile counts (' + session + ')', async () => {
    const { cli, cleanup } = sandbox(session);
    try {
      const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
      const events = subscribe(url + 'events'), model = await events.next();
      events.close();
      const nodes = nodesWithContent(model), lists = new Map();
      assert.ok(nodes.length, 'no content keys');
      for (const n of nodes) lists.set(n.content, (await content(url, n.content)).body ?? []);

      // The items behind each tile add up to its value, within rounding.
      for (const n of nodes) {
        const total = tokens(lists.get(n.content));
        assert.ok(Math.abs(total - n.value) <= Math.max(1, lists.get(n.content).length), n.content + ': items add up to ' + total + ', tile is ' + n.value);
      }
      // The compaction summary is listed under the tile that counts it.
      assert.deepEqual([...lists].filter(([, list]) => list.some((x) => SUMMARY.test(x.summary))).map(([key]) => key), summaryAt);
      // A skill call is listed under its skill.
      if (skill) {
        const node = nodes.find((n) => n.content === 'calls:Skill › ' + skill);
        assert.ok(node, 'no content key for the skill call');
        const [call] = lists.get(node.content);
        assert.equal(call.summary, skill);
        const full = (await content(url, node.content, call.i)).body;
        assert.equal(full.sections[0].input.skill, skill);
        assert.equal(tokens(full.sections), node.value);
      }
    } finally {
      cleanup();
    }
  });
}

test('another open session becomes live, updates, and returns to history when closed', async () => {
  const { dir, cli, cleanup } = sandbox();
  const file = join(dir, 'fixture-request.jsonl');
  const registry = join(dir, '..', '..', 'sessions');
  const registration = join(registry, `${process.pid}.json`);
  let events;
  try {
    copyFileSync(join(fixtureDir, 'fixture-request.jsonl'), file);
    mkdirSync(registry);
    writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: 'fixture-request', kind: 'interactive', status: 'idle' }));
    const url = cli('--serve', '--no-open', '--history', 'none').split('\n')[0];
    events = subscribe(url + 'events?session=fixture-request');
    const first = await events.next();
    assert.equal(first.sessions.find(s => s.id === 'fixture-request').open, true);
    const before = JSON.parse((await get(url + 'transcript?session=fixture-request')).body).total;
    appendFileSync(file, line({ type: 'user', message: { role: 'user', content: 'Another open session prompt' } }));
    await events.next();
    assert.ok(JSON.parse((await get(url + 'transcript?session=fixture-request')).body).total > before);
    rmSync(registration);
    const closed = await events.next(15000);
    assert.ok(!closed.sessions.find(s => s.id === 'fixture-request').open);
    writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: 'fixture-request', kind: 'interactive', status: 'idle' }));
    const resumed = await events.next();
    assert.equal(resumed.sessions.find(s => s.id === 'fixture-request').open, true);
  } finally { events?.close(); cleanup(); }
});
