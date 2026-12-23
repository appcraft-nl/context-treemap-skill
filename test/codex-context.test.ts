import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, content } from '../scripts/lib/providers/codex/context.ts';
import { timeline } from '../scripts/lib/providers/codex/transcript.ts';
import type { CodexLive } from '../scripts/lib/providers/codex/context.ts';
import type { TreeNode } from '../scripts/lib/types.d.ts';
import { required } from '../test-support/assertions.ts';

const record = (type: string, payload: Record<string, unknown>) => ({ type, payload, timestamp: '2026-01-01T00:00:00Z' });
const item = (payload: Record<string, unknown>) => record('response_item', payload);
const event = (type: string, fields: Record<string, unknown>) => record('event_msg', { type, ...fields });
const message = (role: string, text: string, id: string, kind?: string) => item({ type: 'message', id, role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...(kind && { internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] } }) });
const usage = (input: number, output: number, cached = 0, reasoning = 0) => ({ input_tokens: input, output_tokens: output, cached_input_tokens: cached, reasoning_output_tokens: reasoning, total_tokens: input + output });
const response = (response_id: string, u: ReturnType<typeof usage>, cumulative: ReturnType<typeof usage>, extra: Record<string, unknown> = {}) => record('token_usage_record', { response_id, usage: u, thread_token_usage: cumulative, model: 'gpt-test', ...extra });
const count = (last: Partial<ReturnType<typeof usage>>, total: Partial<ReturnType<typeof usage>>, window: number | null = 1000) => event('token_count', { info: { last_token_usage: last, total_token_usage: total, model_context_window: window } });
const sum = (nodes: TreeNode[]): number => nodes.reduce((n, node) => n + (node.children ? sum(node.children) : node.value), 0);
const cat = (live: CodexLive, name: string) => required(live.nodes.find((node) => node.name === name), `Missing category ${name}`);
const contentRows = (live: CodexLive, key: string) => {
  const rows = content(live, key, null);
  assert.ok(Array.isArray(rows));
  return rows;
};
const contentItem = (live: CodexLive, key: string, index: number) => {
  const item = content(live, key, index);
  assert.ok(item && !Array.isArray(item));
  return item;
};
const verify = (live: CodexLive) => {
  assert.equal(sum(live.nodes), live.total);
  function descend(nodes: TreeNode[]) {
    for (const n of nodes) {
      assert.ok(required(n.value) >= 0 && Number.isInteger(n.value));
      if (n.children) { assert.equal(sum(n.children), n.value); descend(n.children); }
      if (n.content) {
        const rows = contentRows(live, n.content);
        assert.equal(rows.reduce((s, row) => s + row.tokens, 0), n.value);
        for (const row of rows) {
          const detail = contentItem(live, n.content, row.i);
          assert.equal(detail.sections.reduce((s, sec) => s + sec.tokens, 0), row.tokens);
        }
      }
    }
  }
  descend(live.nodes);
};

test('Codex reports latest occupancy, output reasoning/cache subsets and pending tool results', () => {
  const u1 = usage(130, 20, 100, 8), u2 = usage(240, 16, 200, 6), total = usage(370, 36, 300, 14);
  const entries = [
    record('session_meta', { base_instructions: { text: 'Instructions' } }),
    event('task_started', { model_context_window: 1000 }),
    record('turn_context', { model: 'gpt-test', effort: 'high' }),
    message('developer', 'Instructions', 'base', 'model.base_instructions'),
    message('user', 'Prompt', 'p'),
    item({ type: 'reasoning', id: 'r1', encrypted_content: 'opaque' }),
    message('assistant', 'Reply', 'a1'),
    response('first', u1, u1),
    count(u1, u1),
    message('user', 'Another prompt', 'p2'),
    item({ type: 'reasoning', id: 'r2', encrypted_content: 'opaque' }),
    item({ type: 'function_call', id: 'a2', call_id: 'c', name: 'fetch', namespace: 'mcp__demo', arguments: '{"query":"test"}' }),
    response('second', u2, total),
    item({ type: 'function_call_output', id: 'out', call_id: 'c', output: 'Pending result' }),
    count(u2, total),
    count(u2, total),
  ];
  const live = analyze(entries);
  assert.equal(live.total, 256);
  assert.equal(live.accuracy, 'reported');
  assert.equal(live.window, 1000);
  assert.equal(live.model, 'gpt-test');
  assert.equal(live.effort, 'high');
  assert.deepEqual(live.cumulative, { input: 370, output: 36, cached: 300, reasoning: 14, total: 406 });
  assert.equal(live.counted.get('10')?.tokens, 6);
  assert.equal(live.counted.get('11')?.tokens, 10);
  assert.equal(live.counted.has('13'), false);
  assert.equal(cat(live, 'System prompt').value, 3);
  assert.ok(cat(live, 'Unattributed context').value > 0);
  verify(live);
});

test('duplicate and auxiliary response usage cannot replace the context snapshot', () => {
  const main = usage(100, 4), aux = usage(800, 5), spending = usage(900, 9);
  const entries = [message('user', 'A prompt', 'p'), message('assistant', 'A reply', 'a'), response('main', main, main), count(main, main),
    response('aux', aux, spending), event('raw_response_completed', { response_id: 'aux', guardian: { model: 'guardian' }, token_usage: aux }),
    count(main, spending), response('main', main, spending), message('user', 'Pending prompt', 'pending')];
  const live = analyze(entries);
  assert.equal(live.total, 104);
  assert.equal(live.cumulative!.total, 909);
  assert.equal(live.counted.has('8'), false);
  verify(live);
});

test('legacy token_count snapshots retain latest nonduplicate response and handle missing window', () => {
  const u = usage(100, 5);
  const entries = [message('user', 'Prompt', 'p'), message('assistant', 'Reply', 'a'), count(u, u, null), message('user', 'Another prompt', 'p2'), count(u, u, null)];
  const live = analyze(entries);
  assert.equal(live.total, 105);
  assert.equal(live.window, null);
  assert.ok(!live.counted.has('3'));
  verify(live);
});

test('compaction replaces effective history, preserves original item identity, and labels local estimate', () => {
  const keep = message('user', 'Retained prompt', 'keep');
  const entries = [keep, message('assistant', 'This reply was removed', 'gone'), count(usage(200, 10), usage(200, 10)),
    record('compacted', { message: 'A new summary', replacement_history: [keep.payload, message('user', 'A new summary', 'sum').payload] }),
    count({ input_tokens: 0, output_tokens: 0, total_tokens: 40 }, usage(200, 10))];
  const live = analyze(entries);
  assert.equal(live.total, 40);
  assert.equal(live.accuracy, 'estimated');
  assert.ok(live.counted.has('0'));
  assert.equal(live.counted.has('1'), false);
  assert.ok(cat(live, 'Compaction summary').value > 0);
  verify(live);
});

test('an unmeasured compaction does not keep a stale occupancy snapshot', () => {
  const entries = [message('user', 'Old prompt', 'p'), count(usage(100, 3), usage(100, 3)), record('compacted', { message: 'Short summary', replacement_history: [message('user', 'Short summary', 'summary').payload] })];
  const live = analyze(entries);
  assert.equal(live.accuracy, 'estimated');
  assert.equal(live.counted.has('0'), false);
  assert.ok(required(live.total) < 103);
  verify(live);
});

test('recorded declarations and injected instructions are counted once; estimates fit a small budget', () => {
  const text = '# AGENTS.md instructions\n' + 'Long project instructions. '.repeat(60);
  const entries = [
    record('session_meta', { base_instructions: { text: 'System instructions' } }),
    message('developer', 'System instructions', 'base', 'model.base_instructions'),
    message('user', text, 'project', 'agents_md.instructions'),
    message('developer', '### Available skills\n- demo: Example (file: /tmp/demo/SKILL.md)', 'skills', 'host_skills.instructions'),
    item({ type: 'additional_tools', id: 'tools', role: 'developer', tools: [{ type: 'namespace', name: 'mcp__demo', description: 'Demo tools', tools: [{ name: 'fetch', type: 'function', description: 'Fetch', parameters: { type: 'object' } }] }] }),
    record('world_state', { full: true, state: { agents_md: { text }, tools: { mcp__demo: { tool_count: 1 } } } }),
    message('user', 'Prompt', 'p'),
    message('assistant', 'Reply', 'a'),
    count(usage(49, 1), usage(49, 1))];
  const live = analyze(entries);
  assert.equal(live.total, 50);
  assert.ok(cat(live, 'Project instructions').value > 0);
  assert.ok(live.details.has('tool:mcp__demo__fetch'));
  assert.ok(live.details.has('server:demo'));
  assert.ok(live.details.has('skill:demo'));
  verify(live);
});

test('no usage provides an estimate or unavailable if nothing model-visible was recorded', () => {
  assert.equal(analyze([]).total, null);
  assert.equal(analyze([]).accuracy, 'unavailable');
  const live = analyze([message('user', 'Prompt', 'p')]);
  assert.equal(live.accuracy, 'estimated');
  assert.equal(live.window, null);
  assert.equal(live.total, 2);
  verify(live);
});

test('child thread uses inherited context but starts its own measurement and cumulative spending', () => {
  const parentUsage = usage(100, 4), childUsage = usage(120, 8);
  const inherited = [record('session_meta', { id:'child', subagent_history_start_ordinal:6, base_instructions:{ text:'Child instructions' } }),
    record('session_meta', { id:'parent', base_instructions:{ text:'Parent instructions' } }),
    record('turn_context', { model:'parent-model', effort:'medium' }), message('user', 'Inherited prompt', 'p'),
    response('parent-response', parentUsage, parentUsage, { thread_id:'parent' }), count(parentUsage, parentUsage, 1000),
    event('thread_settings_applied', { thread_settings:{ model:'child-model', reasoning_effort:'high' } }),
    event('task_started', { model_context_window:2000 }), message('user', 'Child task', 'c')];
  const pending = analyze(inherited);
  assert.equal(pending.accuracy, 'estimated');
  assert.equal(pending.model, 'child-model');
  assert.equal(pending.effort, 'high');
  assert.equal(pending.window, 2000);
  assert.equal(pending.cumulative, undefined);
  assert.ok(pending.counted.has('3'));
  verify(pending);
  const measured = analyze([...inherited, message('assistant', 'Child response', 'a'), response('child-response', childUsage, childUsage, { model:'child-model', thread_id:'child' }), count(childUsage, childUsage, 2000)]);
  assert.equal(measured.total, 128);
  assert.equal(measured.cumulative!.total, 128);
  assert.equal(measured.window, 2000);
  verify(measured);
});

test('rollbacks remove newest user turns and invalidate prior measured context', () => {
  const u = usage(80, 8);
  const live = analyze([message('user','Keep this','u1'), message('assistant','Keep reply','a1'), message('user','Remove this','u2'),
    message('assistant','Remove reply','a2'), count(u,u), event('thread_rolled_back', { num_turns:1 }), count(u,u)]);
  assert.equal(live.accuracy,'estimated');
  assert.ok(live.counted.has('0'));
  assert.ok(live.counted.has('1'));
  assert.equal(live.counted.has('2'),false);
  assert.equal(live.counted.has('3'),false);
  verify(live);
});

test('tool inputs and results from a retained response reconcile in a single content item', () => {
  const u1 = usage(80, 4), u2 = usage(120, 2), aggregate = usage(200, 6);
  const live = analyze([message('user','Prompt','p'), item({ type:'custom_tool_call', name:'run', id:'in', call_id:'id', input:'abcd' }),
    response('r1',u1,u1), item({ type:'custom_tool_call_output', id:'out', call_id:'id', output:'response' }), count(u1,u1),
    message('assistant','Done','a'), response('r2',u2,aggregate), count(u2,aggregate)]);
  const input = required(live.counted.get('1')), result = required(live.counted.get('3'));
  assert.equal(input.key,result.key);
  assert.equal(input.tokens,4);
  assert.equal(result.tokens,2);
  const rows = contentRows(live,input.key);
  assert.equal(rows.length,1);
  assert.equal(rows[0].tokens,6);
  assert.deepEqual(contentItem(live,input.key,0).sections.map((s)=>s.tokens),[4,2]);
  verify(live);
});

test('measurement keeps its model and window until a new response is recorded', () => {
  const u1 = usage(100, 4), u2 = usage(130, 5);
  const entries = [record('turn_context', { model:'old-model', effort:'medium' }), event('task_started',{model_context_window:1000}),
    message('user','Prompt','p'), message('assistant','Reply','a1'), response('r1',u1,u1,{model:'old-model'}), count(u1,u1),
    event('thread_settings_applied',{thread_settings:{model:'new-model',reasoning_effort:'high'}}), event('task_started',{model_context_window:2000}),
    count(u1,u1,2000), message('user','Next prompt','p2')];
  const pending = analyze(entries);
  assert.equal(pending.model,'old-model');
  assert.equal(pending.window,1000);
  assert.equal(pending.effort,'medium');
  const measured = analyze([...entries,message('assistant','Reply','a2'),response('r2',u2,usage(230,9),{model:'new-model'}),count(u2,usage(230,9),2000)]);
  assert.equal(measured.model,'new-model');
  assert.equal(measured.window,2000);
  assert.equal(measured.effort,'high');
  verify(pending);
  verify(measured);
});

test('explicit stale context-window usage does not overwrite a new compaction window', () => {
  const old = usage(80, 8), stale = usage(100, 10), current = usage(30, 2);
  const entries = [record('session_meta',{context_window:{window_id:'old'}}),message('user','Keep this','u1'), count(old,old),
    record('compacted',{window_id:'new',message:'Summary',replacement_history:[message('user','Summary','s').payload]}),
    record('token_usage_record',{response_id:'stale',window_id:'old',usage:stale}),
    event('token_count',{window_id:'old',info:{last_token_usage:stale,total_token_usage:stale,model_context_window:1000}}),
    message('assistant','New response','a2'), record('token_usage_record',{response_id:'current',window_id:'new',usage:current}),
    event('token_count',{window_id:'old',info:{last_token_usage:stale,total_token_usage:stale,model_context_window:1000}})];
  const live = analyze(entries);
  assert.equal(live.total,32);
  verify(live);
});

test('child history boundary uses stored ordinals even if the parsed record array has gaps', () => {
  const parent = usage(80, 8), child = usage(100, 4);
  const entries = [
    { ...record('session_meta',{id:'child',subagent_history_start_ordinal:100}),ordinal:0 },
    { ...message('user','Inherited prompt','parent-p'),ordinal:15 },
    { ...response('parent-r',parent,parent,{thread_id:'parent'}),ordinal:90 },
    { ...event('task_started',{model_context_window:2000}),ordinal:101 },
    { ...message('user','Child prompt','child-p'),ordinal:102 },
    { ...message('assistant','Child reply','child-a'),ordinal:103 },
    { ...response('child-r',child,child,{thread_id:'child'}),ordinal:104 },
  ];
  const live = analyze(entries);
  assert.equal(live.accuracy,'reported');
  assert.equal(live.total,104);
  assert.equal(live.cumulative!.total,104);
  assert.equal(live.window,2000);
  assert.ok(live.counted.has('1'));
  verify(live);
});

test('timeline source for a multi-definition record links to the whole declarations tile', () => {
  const live = analyze([item({type:'additional_tools',id:'defs',tools:[{type:'namespace',name:'mcp__demo',tools:[{type:'function',name:'one',parameters:{}},{type:'function',name:'two',parameters:{}}]}]})]);
  const allocated = required(live.counted.get('0'));
  assert.equal(allocated.tokens,live.total);
  assert.equal(contentRows(live,allocated.key).reduce((n,r)=>n+r.tokens,0),allocated.tokens);
  verify(live);
});

test('legacy token_count can match an unrelated auxiliary usage by coincidence', () => {
  const same = usage(100, 4), total = usage(200, 8);
  const entries = [message('user','Prompt','p'), message('assistant','Reply','a'),count(same,same),
    event('raw_response_completed',{response_id:'later-guardian',guardian:{},token_usage:same})];
  const before = analyze(entries);
  assert.equal(before.accuracy,'reported');
  assert.equal(before.total,104);
  const after = analyze([...entries,message('user','Next prompt','p2'),message('assistant','Next reply','a2'),count(same,total)]);
  assert.equal(after.total,104);
  assert.ok(after.counted.has('5'));
  verify(before);
  verify(after);
});

test('opaque reasoning without usage uses the model-specific ciphertext estimate', () => {
  const entries = [
    record('turn_context', { model: 'gpt-6.2-sol' }),
    item({ type: 'reasoning', id: 'opaque', encrypted_content: 'A'.repeat(6000) }),
    record('turn_context', { model: 'unknown-model' }),
    item({ type: 'reasoning', id: 'unknown', encrypted_content: 'A'.repeat(6000) }),
    item({ type: 'reasoning', id: 'summary', summary: [{ type: 'summary_text', text: 'Readable reasoning summary' }] }),
  ];
  const live = analyze(entries);
  assert.equal(live.counted.get('1')?.tokens, 144);
  assert.equal(live.counted.get('3')?.tokens, 1);
  assert.ok(required(live.counted.get('4')?.tokens) > 1);
  verify(live);
});

test('missing reasoning usage splits reported output using ciphertext weights, but explicit zero wins', () => {
  const reason = item({ type: 'reasoning', id: 'opaque', encrypted_content: 'A'.repeat(6000) });
  const u = { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 };
  const entries = [record('turn_context', { model: 'gpt-6.2-sol' }), reason, message('assistant', 'Reply', 'reply')];
  const estimated = analyze([...entries, count(u, u)]);
  assert.equal(estimated.counted.get('1')?.tokens, 144);
  assert.equal(estimated.counted.get('2')?.tokens, 56);
  verify(estimated);
  const zero = { ...u, reasoning_output_tokens: 0 };
  const measured = analyze([...entries, count(zero, zero)]);
  assert.equal(measured.counted.get('1')?.tokens ?? 0, 0);
  assert.equal(measured.counted.get('2')?.tokens, 200);
  verify(measured);
});


test('Codex content selections map to original transcript rows and grouped tool calls', () => {
  const entries = [
    message('user', 'Repeated prompt', 'first'),
    item({ type: 'function_call', id: 'tool', call_id: 'c', name: 'fetch', arguments: '{}' }),
    item({ type: 'function_call_output', id: 'result', call_id: 'c', output: 'Result' }),
    message('user', 'Repeated prompt', 'second'),
  ];
  const live = analyze(entries);
  const { rows, contentSectionEntries } = timeline(entries, live);
  assert.deepEqual(contentSectionEntries('category:Messages:User prompts', 0), [0]);
  assert.deepEqual(contentSectionEntries('category:Messages:User prompts', 1), [3]);
  assert.deepEqual(contentSectionEntries('calls', 0), [1, 2]);
  assert.equal(rows[required(contentSectionEntries('calls', 0)[0])].kind, 'call');
  assert.deepEqual(contentSectionEntries('category:Messages', 2), [3]);
});
