// JSON drawn as a tree in the dialogs (page/json.js): which JSON needs one, and what each part of it becomes. The page's
// scripts are classic scripts; helpers.js and highlight.js run with it, as json.js uses them, and none of it needs a DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// The classic scripts expose these functions into the VM context below.
interface JsonContext {
  jsonIn(text: string): object | undefined;
  jsonNeedsTree(value: unknown): boolean;
  jsonTreeHtml(value: object, mark: (text: string) => string, path?: unknown): string;
  esc(value: unknown): string;
}
const page = {} as JsonContext;
const source = ['helpers.js', 'highlight.js', 'json.js'].map((f) => readFileSync(new URL('../scripts/page/' + f, import.meta.url), 'utf8')).join('\n');
runInNewContext(source + '\nthis.jsonIn = jsonIn; this.jsonNeedsTree = jsonNeedsTree; this.jsonTreeHtml = jsonTreeHtml; this.esc = esc;', page, { filename: 'page.js' });
const tree = (v: object, path?: string) => page.jsonTreeHtml(v, page.esc, path);
// The tree in order: each label as ['key', its text], each <pre> as [its attributes, its text].
const outline = (html: string) => [...html.matchAll(/<code>([\s\S]*?)<\/code>|<pre([^>]*)>([\s\S]*?)<\/pre>/g)]
  .map((m) => (m[1] != null ? ['key', m[1]] : [m[2].trim(), m[3]]));

test('only JSON of an object or array, whole', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(page.jsonIn(' {"a": 1}'))), { a: 1 });
  assert.equal(page.jsonIn('[1, 2'), undefined);
  assert.equal(page.jsonIn('"text"'), undefined);
  assert.equal(page.jsonIn('42'), undefined);
  assert.equal(page.jsonIn('Some {"a": 1}'), undefined);
});

test('a tree only for strings of more than a line, or that hold JSON', () => {
  assert.equal(page.jsonNeedsTree({ a: 1, b: ['x', true, null], c: { d: 'one line' } }), false);
  assert.equal(page.jsonNeedsTree({ a: [{ b: 'two\nlines' }] }), true);
  assert.equal(page.jsonNeedsTree(['{"a": 1}']), true);
  assert.equal(page.jsonNeedsTree(['{ not json']), false);
});

test('every key a label; a one-line value beside it, a string as plain text; a multi-line string in its own block', () => {
  const html = tree({ type: 'instructions', n: 3, ok: null, empty: '', files: [{ path: '/u/CLAUDE.md', tags: ['a', 'b'], content: '## Workflow\n- Keep "it" short.' }] });
  assert.deepEqual(outline(html), [
    ['key', 'type'], ['class="jv"', 'instructions'],
    ['key', 'n'], ['class="jv" data-hl="json"', '3'],
    ['key', 'ok'], ['class="jv" data-hl="json"', 'null'],
    ['key', 'empty'], ['class="jv" data-hl="json"', '&quot;&quot;'],
    ['key', 'files'], ['key', '[0]'],
    ['key', 'path'], ['class="jv"', '/u/CLAUDE.md'],
    ['key', 'tags'], ['data-hl="json"', '[\n  &quot;a&quot;,\n  &quot;b&quot;\n]'],
    ['key', 'content'], ['data-hl="md"', '## Workflow\n- Keep &quot;it&quot; short.'],
  ]);
  assert.match(html, /<div class="jrow"><code>type<\/code><pre class="jv">/);
  assert.match(html, /<code>files<\/code><div class="kv jt"><code>\[0\]<\/code><div class="kv jt">/);
});

test('a string that holds JSON is drawn as a tree of its own, and says so', () => {
  const html = tree({ result: '{"ok": true, "log": "a\\nb"}' });
  assert.match(html, /<code>result<span class="jnote">JSON in a string<\/span><\/code><div class="kv jt">/);
  assert.deepEqual(outline(html).slice(1), [['key', 'ok'], ['class="jv" data-hl="json"', 'true'], ['key', 'log'], ['data-hl="auto"', 'a\nb']]);
});

test('an edit\'s sides in the call\'s file\'s language, tinted; text guessed as a whole', () => {
  const html = tree({ edits: [{ old_string: 'a\nb', new_string: 'c\nd' }], note: { text: 'Say hi;\nok' } }, 'src/x.ts');
  assert.deepEqual(outline(html).filter(([k]) => k !== 'key').map(([a]) => a),
    ['data-hl="c" data-tint="del"', 'data-hl="c" data-tint="add"', 'data-hl="auto"']);
});

test('search marks keys and values', () => {
  const re = /line/gi;
  const html = page.jsonTreeHtml({ lines: 'one line\ntwo' }, (s: string) => s.replace(re, '<mark>$&</mark>'));
  assert.match(html, /<code><mark>line<\/mark>s<\/code>/);
  assert.match(html, /one <mark>line<\/mark>\ntwo/);
});
