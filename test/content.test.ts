// The content view's item in full: images come with a data URL the page can show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstLine } from '../scripts/lib/content.ts';
import type { Call } from '../scripts/lib/providers/claude/types.d.ts';
import { contentItem } from '../scripts/lib/providers/claude/content.ts';

const png = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' };

test('an image block carries its data URL', () => {
  const [s] = contentItem({ w: 10, v: 10, block: { type: 'image', source: png } }).sections;
  assert.deepEqual(s.images, ['data:image/png;base64,iVBORw0KGgo=']);
  assert.match(s.text ?? '', /^\[image, image\/png/);
});

test('a tool result carries the images it returned', () => {
  const x: Call = { input: 5, result: 20, use: { type: 'tool_use', id: 't1', input: { file_path: '/a/b.png' } },
    res: { type: 'tool_result', content: [{ type: 'text', text: 'read' }, { type: 'image', source: png }] } };
  const result = contentItem(x).sections[1];
  assert.deepEqual(result.images, ['data:image/png;base64,iVBORw0KGgo=']);
});

test('a text block has no images', () => {
  assert.equal(contentItem({ w: 1, v: 1, block: { type: 'text', text: 'hi' } }).sections[0].images, undefined);
});

test('an environment snapshot sent as an object is shown as its fields', () => {
  const attachment = { type: 'environment', snapshot: { workingDirectory: '/w', platform: 'darwin' } };
  const [s] = contentItem({ w: 1, v: 1, attachment }).sections;
  assert.equal(s.text, 'workingDirectory: /w\nplatform: darwin');
});

test('a summary line leaves out ANSI codes', () => {
  assert.equal(firstLine('\x1b[1mContext usage\x1b[22m\nmore'), 'Context usage');
});
