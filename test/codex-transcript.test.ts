import { test } from 'node:test';
import assert from 'node:assert/strict';
import { required } from '../test-support/assertions.ts';
import { responseItem, timelineItems, timeline, promptOf } from '../scripts/lib/providers/codex/transcript.ts';

const r = (type: string, payload: Record<string, unknown>) => ({ timestamp: '2026-03-01T10:00:00Z', type, payload });
const msg = (role: string, text: string, id?: string) => r('response_item', { type: 'message', role, id, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
const ev = (type: string, fields: Record<string, unknown>) => r('event_msg', { type: 'item_completed', item: { type, ...fields } });
const item = (type: string, fields: Record<string, unknown>) => r('response_item', { type, ...fields });

test('additional tool definitions retain a JSON array with multiline descriptions', () => {
  const namespace = { type: 'namespace', name: 'functions', tools: [
    { type: 'custom', name: 'exec', description: 'Run JavaScript.\n- Use `text()` for output.' },
  ] };
  for (const tools of [[namespace, { type: 'function', name: 'wait', description: 'Wait' }], [namespace], []]) {
    const { full } = timeline([item('additional_tools', { role: 'system', tools })], {});
    const section = required(full(0)).sections[0];
    assert.equal(section.label, 'Additional tools');
    assert.deepEqual(JSON.parse(required(section.text)), tools);
  }
});

test('deduplicates visible message events while preserving repeated prompts, developer and injected user context', () => {
  const logs = [msg('developer', 'developer policy'), msg('user', '# AGENTS.md instructions\nKeep files small'), msg('system', 'system settings'),
    ev('UserMessage', { id: 'ui-a', content: [{ type: 'text', text: 'do this' }] }), msg('user', 'do this', 'raw-a'),
    ev('AgentMessage', { id: 'reply-a', content: [{ type: 'Text', text: 'working' }] }), msg('assistant', 'working', 'reply-a'),
    msg('user', 'do this', 'raw-b'), ev('UserMessage', { id: 'ui-b', content: [{ type: 'text', text: 'do this' }] }),
    ev('UserMessage', { id: 'ui-c', content: [{ type: 'text', text: 'visible only' }] })];
  const items = timelineItems(logs);
  assert.deepEqual(items.map((x) => [x.kind, x.source]), [['system','0'],['system','1'],['system','2'],['prompt','4'],['reply','6'],['prompt','7'],['prompt','9']]);
  assert.equal(items[1].role, 'user');
  assert.equal(promptOf(logs[1]), '');
  assert.equal(promptOf(logs[3]), 'do this');
  assert.equal(items[3].text, 'do this');
});

test('a visible user message with a skill mention and local image coalesces with the native prompt', () => {
  const logs = [
    item('message', { id: 'raw-prompt', role: 'user',
      content: [{ type: 'input_text', text: 'review the image' }, { type: 'input_image', image_url: 'data:image/png;base64,abc' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text', 'user.image'] } }),
    ev('UserMessage', { id: 'visible-prompt', content: [
      { type: 'text', text: 'review the image' },
      { type: 'local_image', path: '/tmp/image.png' },
      { type: 'skill', name: 'review-images', path: '/skills/review-images/SKILL.md' },
    ] }),
  ];
  const { rows, full, search } = timeline(logs, { counted: new Map([['0', { key: 'prompts', tokens: 100 }]]) });
  assert.equal(rows.filter((r) => r.kind === 'prompt').length, 1);
  assert.equal(rows[0].key, 'prompts');
  assert.deepEqual(required(full(0)).sections[0].images, ['data:image/png;base64,abc']);
  assert.deepEqual(search('review-images'), [0]);
});

test('keeps call/result order, plain custom input and namespaces; links visible tool errors and child spawn', () => {
  const logs = [item('function_call', { call_id: 'a', namespace: 'mcp__demo', name: 'read', arguments: '{"path":"README.md"}' }),
    item('custom_tool_call', { call_id: 'b', name: 'exec', input: 'plain source' }),
    ev('McpToolCall', { id: 'a', server: 'demo', tool: 'read', result: { isError: true } }), item('function_call_output', { call_id: 'a', output: 'bad read' }),
    item('custom_tool_call_output', { call_id: 'b', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: 'data:image/png;base64,abc' }] }),
    item('function_call', { call_id: 'spawn', namespace: 'collaboration', name: 'spawn_agent', arguments: '{}' }),
    ev('SubAgentActivity', { id: 'spawn', kind: 'started', agent_thread_id: 'child' }), item('function_call_output', { call_id: 'spawn', output: '{}' }),
    item('function_call_output', { call_id: 'orphan', output: 'missing call' })];
  const items = timelineItems(logs);
  assert.deepEqual(items.map((x) => x.kind), ['call','call','result','result','call','result','result']);
  assert.equal(items[0].tool, 'mcp__demo__read');
  assert.deepEqual(items[1].input, { input: 'plain source' });
  assert.equal(items[2].error, true);
  assert.equal(items[4].agent, 'child');
  assert.deepEqual(items[3].sections[0].images, ['data:image/png;base64,abc']);
  const { rows, full, search } = timeline(logs, { counted: new Map([['0', { key: 'tools', tokens: 9 }]]) });
  assert.equal(rows[0].key, 'tools'); assert.equal(rows[0].tokens, 9);
  assert.equal(rows[2].answers, 0); assert.equal(rows[3].answers, 1); assert.equal(required(rows.at(-1)).answers, undefined);
  assert.equal(required(required(full(1)).sections[0].input).input, 'plain source');
  assert.deepEqual(search('README.md'), [0]);
});

test('reasoning summaries and opaque placeholders, raw records, compaction, and tool-only lifecycle fallback', () => {
  const logs = [ev('Reasoning', { id: 'thinking', summary_text: ['plan'] }), item('reasoning', { id: 'thinking', encrypted_content: 'ciphertext', summary: [{ type: 'summary_text', text: 'plan' }] }),
    item('reasoning', { encrypted_content: 'secret' }), r('compacted', { message: 'short history', replacement_history: [] }), r('new_unknown', { x: 1 }),
    ev('CommandExecution', { id: 'only-event', command: 'ls', aggregated_output: 'file.txt', status: 'completed', exit_code: 0 })];
  const items = timelineItems(logs);
  assert.deepEqual(items.map((x) => x.kind), ['thinking', 'thinking','compact','raw','call','result']);
  assert.equal(items[0].text.includes('plan'), true);
  assert.equal(items[1].text.includes('opaque'), true);
  assert.equal(items[1].text.includes('secret'), false);
  assert.equal(items[3].text.includes('new_unknown'), true);
  assert.equal(required(timeline(logs, {}).rows.at(-1)).answers, 4);
  assert.equal(required(responseItem(logs[1].payload, 42)).source, '42');
});

test('recorded message metadata distinguishes injected user context and image-only user input', () => {
  const payload = (content: Record<string, unknown>[], kinds: string[]) => item('message', { role: 'user', content, internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } });
  const env = payload([{ type: 'input_text', text: 'Injected context without known tags' }], ['environments.environment_context']);
  const ask = payload([{ type: 'input_text', text: 'Injected' }, { type: 'input_text', text: 'Please proceed' }], ['hooks.additional_context', 'user.text']);
  const img = payload([{ type: 'input_image', image_url: 'data:image/png;base64,abc' }], ['user.image']);
  const projected = timelineItems([env, ask, img]);
  assert.deepEqual(projected.map((x) => x.kind), ['system', 'prompt', 'prompt']);
  assert.equal(projected[1].summary, 'Please proceed');
  assert.deepEqual(projected[2].sections[0].images, ['data:image/png;base64,abc']);
});

test('legacy execution lifecycle has paired call and result without response items', () => {
  const events = [r('event_msg', { type: 'user_message', message: 'run ls' }),
    r('event_msg', { type: 'exec_command_begin', call_id: 'a', command: ['ls'] }),
    r('event_msg', { type: 'exec_command_end', call_id: 'a', stdout: 'No such file', exit_code: 2 }),
    r('event_msg', { type: 'agent_message', message: 'Done' })];
  const { rows } = timeline(events, {});
  assert.deepEqual(rows.map((x) => x.kind), ['prompt', 'call', 'result', 'reply']);
  assert.equal(rows[2].answers, 1);
  assert.equal(rows[2].error, true);
});

test('one collaboration call links every spawned child without duplicating call or result allocation', () => {
  const logs = [item('function_call', { call_id: 'spawn', namespace: 'collaboration', name: 'spawn_agent', arguments: '{}' }),
    ev('SubAgentActivity', { id: 'spawn', kind: 'started', agent_thread_id: 'first' }),
    ev('SubAgentActivity', { id: 'spawn', kind: 'started', agent_thread_id: 'second' }),
    item('function_call_output', { call_id: 'spawn', output: '{}' })];
  const items = timelineItems(logs);
  assert.deepEqual(items[0].agents, ['first', 'second']);
  const { rows } = timeline(logs, { counted: new Map([['0', { key: 'spawn', tokens: 9 }]]) });
  assert.deepEqual(rows.map((x) => [x.kind, x.agent]), [['call', 'first'], ['system', 'second'], ['result', undefined]]);
  assert.equal(rows[2].answers, 0);
  assert.equal(rows[1].key, undefined);
});
