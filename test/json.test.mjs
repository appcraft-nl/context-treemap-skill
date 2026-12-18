// JSON drawn as a tree in the dialogs (page/json.js): which JSON needs one, and what each part of it becomes. The page's
// scripts are classic scripts; helpers.js and highlight.js run with it, as json.js uses them, and none of it needs a DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const page = /** @type {any} */ ({});
const source = ['helpers.js', 'highlight.js', 'json.js'].map((f) => readFileSync(new URL('../scripts/page/' + f, import.meta.url), 'utf8')).join('\n');
runInNewContext(source + '\nthis.jsonIn = jsonIn; this.jsonNeedsTree = jsonNeedsTree; this.jsonTreeHtml = jsonTreeHtml; this.esc = esc;', page, { filename: 'page.js' });
const tree = (/** @type {unknown} */ v, /** @type {string | undefined} */ path) => page.jsonTreeHtml(v, page.esc, path);
// Each <pre> as [its data-hl, its text], in order.
const pres = (/** @type {string} */ html) => [...html.matchAll(/<pre data-hl="([^"]*)"[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => [m[1], m[2]]);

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

test('a multi-line string in its own block, its escapes decoded, coloured by the file a sibling path names', () => {
  const html = tree({ type: 'instructions', files: [{ path: '/u/CLAUDE.md', type: 'User', content: '## Workflow\n- Keep "it" short.' }] });
  assert.deepEqual(pres(html), [
    ['json', '&quot;type&quot;: &quot;instructions&quot;'],
    ['json', '&quot;path&quot;: &quot;/u/CLAUDE.md&quot;\n&quot;type&quot;: &quot;User&quot;'],
    ['md', '## Workflow\n- Keep &quot;it&quot; short.'],
  ]);
  assert.match(html, /<code>files<\/code><div class="kv jt"><code>\[0\]<\/code><div class="kv jt">/);
  assert.match(html, /<code>content<\/code><pre/);
});

test('a string that holds JSON is drawn as a tree of its own, and says so', () => {
  const html = tree({ result: '{"ok": true, "log": "a\\nb"}' });
  assert.match(html, /<code>result<span class="jnote">JSON in a string<\/span><\/code><div class="kv jt">/);
  assert.deepEqual(pres(html), [['json', '&quot;ok&quot;: true'], ['auto', 'a\nb']]);
});

test('an edit\'s sides in the call\'s file\'s language, tinted; text guessed as a whole', () => {
  const html = tree({ edits: [{ old_string: 'a\nb', new_string: 'c\nd' }], note: { text: 'Say hi;\nok' } }, 'src/x.ts');
  assert.deepEqual([...html.matchAll(/<pre([^>]*)>/g)].map((m) => m[1]),
    [' data-hl="c" data-tint="del"', ' data-hl="c" data-tint="add"', ' data-hl="auto"']);
});

test('search marks keys and values', () => {
  const re = /line/gi;
  const html = page.jsonTreeHtml({ lines: 'one line\ntwo' }, (/** @type {string} */ s) => s.replace(re, '<mark>$&</mark>'));
  assert.match(html, /<code><mark>line<\/mark>s<\/code>/);
  assert.match(html, /one <mark>line<\/mark>\ntwo/);
});
