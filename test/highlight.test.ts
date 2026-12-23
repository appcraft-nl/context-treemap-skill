// The dialogs' syntax colours (page/highlight.js): what each kind of text gets coloured as. The script is a classic page
// script; its tokenizer needs no DOM, so it runs here on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// The classic script populates this context with its global functions.
type Span = [start: number, end: number, kind: string];
interface HighlightContext {
  spans(text: string, lang: string | null | undefined): Span[];
  guessLang(text: string, sure: boolean): string | null;
  langOf(path: unknown): string | null;
  argAttrs(key: string, path: unknown): string;
  textAttrs(path: unknown): string;
  ansiSplit(text: string): { text: string; spans: Span[] };
  preHtml(text: string, attrs: string, mark: (text: string) => string): string;
}
const hl = {} as HighlightContext;
runInNewContext(readFileSync(new URL('../scripts/page/highlight.js', import.meta.url), 'utf8'), hl, { filename: 'highlight.js' });
// Each coloured span as [kind, its text], in this realm's arrays.
const shown = (text: string, lang: string) => Array.from(hl.spans(text, lang), ([s, e, k]) => [k, text.slice(s, e)]);

test('code: keywords, strings, numbers and comments', () => {
  assert.deepEqual(shown('const a = "x // y"; // note\nlet b = 0x1f;', 'c'),
    [['kw', 'const'], ['str', '"x // y"'], ['com', '// note'], ['kw', 'let'], ['num', '0x1f']]);
  assert.deepEqual(shown('def f():\n    return None  # done', 'py'), [['kw', 'def'], ['kw', 'return'], ['kw', 'None'], ['com', '# done']]);
});

test('a regex literal is one string, so the quotes in it start none', () => {
  assert.deepEqual(shown('const re = /"|\'|`[/]/g; let x = a / 2 / b;\nreturn /x\\/y/;', 'c'),
    [['kw', 'const'], ['str', '/"|\'|`[/]/g'], ['kw', 'let'], ['num', '2'], ['kw', 'return'], ['str', '/x\\/y/']]);
});

test('a Read result\'s line numbers are a gutter, not numbers', () => {
  assert.deepEqual(shown('     1\tconst a = 2;\n    10→x', 'c'), [['gut', '     1\t'], ['kw', 'const'], ['num', '2'], ['gut', '    10→']]);
});

test('shell: a # starts a comment only after a space or at the start of a line', () => {
  assert.deepEqual(shown('echo a#b # why\n# all', 'sh'), [['builtin', 'echo'], ['com', '# why'], ['com', '# all']]);
});

test('shell: commands, options, variables, substitutions and operators', () => {
  assert.deepEqual(shown('if git status --short; then\n  name="$USER"\n  echo "$(pwd) ${name}" | grep -F \'$USER\'\nfi', 'sh'), [
    ['kw', 'if'], ['cmd', 'git'], ['flag', '--short'], ['op', ';'], ['kw', 'then'], ['var', 'name'], ['op', '='],
    ['str', '"'], ['var', '$USER'], ['str', '"'], ['builtin', 'echo'], ['str', '"'], ['op', '$('], ['builtin', 'pwd'], ['op', ')'],
    ['str', ' '], ['var', '${name}'], ['str', '"'], ['op', '|'], ['cmd', 'grep'], ['flag', '-F'], ['str', "'$USER'"], ['kw', 'fi'],
  ]);
});

test('shell: heredoc languages from commands, filenames, delimiters and content', () => {
  const text = "python3 - <<'END'\nprint(42)\nEND\ncat > config.json <<'EOF'\n{\"enabled\": true}\nEOF\ncat <<SQL\nSELECT 1;\nSQL\ncat <<EOF\nconst x = 1;\nEOF";
  const tokens = shown(text, 'sh');
  for (const token of [['num', '42'], ['kw', 'true'], ['kw', 'SELECT'], ['kw', 'const']]) assert.ok(tokens.some((t) => t.join() === token.join()), JSON.stringify(tokens));
  assert.equal(tokens.filter(([k]) => k === 'delimiter').length, 8);
});

test('shell: quoted heredocs are literal, unquoted ones expand, and multiple bodies are consumed in order', () => {
  const text = "cat <<-'LITERAL' <<EOF\n\t$HOME # literal\n\tLITERAL\n$HOME $(pwd)\nEOF\necho done";
  const tokens = shown(text, 'sh');
  assert.ok(tokens.some(([k, t]) => k === 'str' && t.includes('$HOME # literal')));
  assert.equal(tokens.filter(([k, t]) => k === 'var' && t === '$HOME').length, 1);
  assert.ok(tokens.some(([k, t]) => k === 'builtin' && t === 'pwd'));
  assert.ok(tokens.some(([k, t]) => k === 'builtin' && t === 'echo'));
  assert.equal(tokens.filter(([k]) => k === 'delimiter').length, 4);
});

test('shell: heredoc-looking text in quotes, comments, and here strings does not consume subsequent commands', () => {
  const tokens = shown("echo '<<EOF' # <<BAD\ncat <<<\"x\"\n(( n << 1 ))\necho done", 'sh');
  assert.equal(tokens.filter(([k]) => k === 'delimiter').length, 0);
  assert.equal(tokens.filter(([k, t]) => k === 'builtin' && t === 'echo').length, 2);
});

test('shell: heredocs in numbered Read results retain the gutter and embedded tokens', () => {
  assert.deepEqual(shown("1\tcat <<'JSON'\n2\t{\"a\": true}\n3\tJSON\n4\techo ok", 'sh'), [
    ['gut', '1\t'], ['cmd', 'cat'], ['op', '<<'], ['delimiter', "'JSON'"],
    ['gut', '2\t'], ['str', '"a"'], ['kw', 'true'], ['gut', '3\t'], ['delimiter', 'JSON'], ['gut', '4\t'], ['builtin', 'echo'],
  ]);
});

test('shell: unterminated heredocs and escaped delimiters keep the body separate from commands', () => {
  const tokens = shown('cat <<\\EOF\n$HOME\nEOF\ncat <<PY\nprint(7)', 'sh');
  assert.ok(tokens.some(([k, t]) => k === 'str' && t.includes('$HOME')));
  assert.ok(tokens.some(([k, t]) => k === 'num' && t === '7'));
  assert.equal(tokens.filter(([k]) => k === 'delimiter').length, 3);
});

test('shell: separate commands on one line infer their own heredoc language', () => {
  const tokens = shown("python <<'EOF'; node <<'EOF'\nprint(7)\nEOF\nconst n = 8;\nEOF", 'sh');
  assert.ok(tokens.some(([k, t]) => k === 'kw' && t === 'const'));
  assert.ok(tokens.some(([k, t]) => k === 'num' && t === '7'));
});

test('shell: git commit messages from stdin are Markdown even when they discuss code', () => {
  const body = "feat: SQL and Ruby highlighting; guessing ignores quoted code and prose look-alikes\n\n"
    + "- SQL: keywords in any case, -- and /* */ comments, '' inside strings; .sql and its dialects, and a `sql` argument.\n"
    + '- Ruby: =begin blocks, :symbols and key: labels; .rb, .rake, .gemspec, Gemfile, Rakefile, Podfile.\n'
    + '- Both are guessed from their telltale lines (a language may now have several patterns, summed).\n'
    + '- A whole text\'s guess leaves out what it quotes (code fences, inline code), list items that end in `;`, and the\n'
    + '  words function/static/public without code after them, so replies, hand-backs and summaries stay Markdown; Go\n'
    + '  methods and := count as code; two telltales suffice for a short text.\n\n'
    + 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n';
  for (const command of ['git add -A && git commit -q -F -', 'git commit --file=-', 'git commit -F-', 'git -C "some repo" commit --file "-"']) {
    const header = command + " <<'EOF'\n";
    const text = header + body + 'EOF';
    const inside = Array.from(hl.spans(text, 'sh')).filter(([s, e]) => s >= header.length && e <= header.length + body.length)
      .map(([s, e, k]) => [k, text.slice(s, e)]);
    assert.deepEqual(inside, shown(body, 'md'), command);
  }
});

test('auto: a diff, JSON, Markdown fences, else nothing', () => {
  assert.deepEqual(shown('@@ -1 +1 @@\n-old\n+new\n same', 'auto'), [['hunk', '@@ -1 +1 @@'], ['del', '-old'], ['add', '+new']]);
  assert.deepEqual(shown('{"a": [1, true]}', 'auto'), [['str', '"a"'], ['num', '1'], ['kw', 'true']]);
  assert.deepEqual(shown('Say "hi"\n```py\nx = None\n```\nand it\'s 3', 'auto'), [['kw', 'None']]);
  assert.deepEqual(shown('Done: it\'s 3 "files" for (now)', 'auto'), []);
});

test('Markdown: heads, inline code, bold, links, list marks, quotes and tags', () => {
  assert.deepEqual(shown('# Title\nSome `code` and **bold**, see [docs](https://x.y).\n- item\n> quote\n<system-reminder a="1">hi</system-reminder>', 'auto'),
    [['h', '# Title'], ['code', '`code`'], ['em', '**bold**'], ['link', '[docs](https://x.y)'], ['mk', '-'], ['com', '> quote'],
      ['kw', '<system-reminder a="1">'], ['kw', '</system-reminder>']]);
  assert.deepEqual(shown('1\t# Title\n2\t- item', 'md'), [['gut', '1\t'], ['h', '# Title'], ['gut', '2\t'], ['mk', '-']]);
});

test('XML: tags, attribute values, declarations and CDATA; the text between tags stays plain', () => {
  assert.deepEqual(shown('<?xml version="1.0"?>\n<a:b x=\'1\'>say "hi" 3<![CDATA[<x>]]></a:b>', 'auto'),
    [['kw', '<?xml'], ['str', '"1.0"'], ['kw', '?>'], ['kw', '<a:b'], ['str', "'1'"], ['kw', '>'], ['str', '<![CDATA[<x>]]>'], ['kw', '</a:b'], ['kw', '>']]);
});

test('Java, C# and C++: their keywords, preprocessor lines and annotations', () => {
  assert.deepEqual(shown('#include <vector>\n@Override public sealed class A { std::string s; int n = 0; }', 'c'),
    [['kw', '#include'], ['kw', '@Override'], ['kw', 'public'], ['kw', 'sealed'], ['kw', 'class'], ['kw', 'string'], ['kw', 'int'], ['num', '0']]);
});

test('SQL: keywords in any case, -- comments, strings with doubled quotes', () => {
  assert.deepEqual(shown("SELECT name, COUNT(*) FROM users -- all\nwhere id = 'it''s' AND n > 2;", 'sql'),
    [['kw', 'SELECT'], ['kw', 'COUNT'], ['kw', 'FROM'], ['com', '-- all'], ['kw', 'where'], ['str', "'it''s'"], ['kw', 'AND'], ['num', '2']]);
});

test('Ruby: keywords, # and =begin comments, symbols and key: labels', () => {
  assert.deepEqual(shown("require 'json'\nclass Foo < Bar # base\n  def run(items)\n    items.each do |i| puts :done, key: 1 end\n  end\nend\n=begin\nx\n=end", 'rb'),
    [['kw', 'require'], ['str', "'json'"], ['kw', 'class'], ['com', '# base'], ['kw', 'def'], ['kw', 'do'], ['kw', 'puts'], ['str', ':done'],
      ['str', 'key:'], ['num', '1'], ['kw', 'end'], ['kw', 'end'], ['kw', 'end'], ['com', '=begin\nx\n=end']]);
});

test('SQL and Ruby are guessed from their telltale lines', () => {
  assert.deepEqual(shown('SELECT id\nFROM users\nWHERE id = 1\nORDER BY id;', 'auto'),
    [['kw', 'SELECT'], ['kw', 'FROM'], ['kw', 'WHERE'], ['num', '1'], ['kw', 'ORDER'], ['kw', 'BY']]);
  assert.deepEqual(shown("require 'json'\n\nclass Foo\n  def run\n    puts 'hi'\n  end\nend", 'auto'),
    [['kw', 'require'], ['str', "'json'"], ['kw', 'class'], ['kw', 'def'], ['kw', 'puts'], ['str', "'hi'"], ['kw', 'end'], ['kw', 'end']]);
  assert.deepEqual(shown('select:Read,Edit', 'code'), []);
  // Prose that quotes code, in backticks or fences, is still prose: what it quotes is coloured, not the prose.
  assert.deepEqual(shown('Changes:\n- the list is built once;\n- reminders show as system;\n- a row stays blank;\n- one picker;', 'auto').map(([k]) => k), ['mk', 'mk', 'mk', 'mk']);
  assert.equal(hl.guessLang('A new function, in the module.\nStatic mode does not follow it.\nThe public api changed a lot.\nA function for each.', true), null);
  assert.equal(hl.guessLang('public static void main(String[] args) {\n  int n = f();\n}', false), 'c');
  assert.equal(hl.guessLang('func (s *Store) User(id int) (*User, error) {\n\tq := `SELECT name FROM users WHERE id = ?`\n\trow := s.db.QueryRow(q, id)\n\treturn scan(row)\n}', true), 'c');
  const reply = 'Done. Lines with `✔` are green, `1 failed` red:\n- `const a = 1;`\n- `x => y`;\n- `✖ fail`\n```js\nlet b = 2;\nconst c = d => e;\n```';
  assert.deepEqual(shown(reply, 'auto').map(([k]) => k), ['code', 'code', 'mk', 'code', 'mk', 'code', 'mk', 'code', 'kw', 'num', 'kw']);
});

test('guessing: code in an argument from one telltale, a whole text from several', () => {
  assert.deepEqual(shown("location.reload(); 'ok'", 'code'), [['str', "'ok'"]]);
  assert.deepEqual(shown('hello world', 'code'), []);
  assert.deepEqual(shown('import os\n\ndef main():\n    print(os.getcwd())', 'auto'), [['kw', 'import'], ['kw', 'def']]);
  assert.deepEqual(shown('cd into the folder; then run it', 'auto'), []);
});

test('a fence without a language may hold a diff', () => {
  assert.deepEqual(shown('```\n--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n```', 'md'), [['hunk', '@@ -1 +1 @@'], ['del', '-x'], ['add', '+y']]);
});

test('a file\'s language comes from its extension', () => {
  assert.equal(hl.langOf('/w/src/a.tsx'), 'c');
  assert.equal(hl.langOf('/w/run.SH'), 'sh');
  assert.equal(hl.langOf('/w/README.md'), 'md');
  assert.equal(hl.langOf('/w/notes.txt'), null);
  assert.equal(hl.langOf('/w/db/schema.SQL'), 'sql');
  assert.equal(hl.langOf('/w/Gemfile'), 'rb');
  assert.equal(hl.langOf(undefined), null);
});

test('a <pre> says what it holds: a call\'s arguments by their name and file, a text by its file', () => {
  assert.equal(hl.argAttrs('command', undefined), ' data-hl="sh"');
  assert.equal(hl.argAttrs('old_string', '/w/a.py'), ' data-hl="py" data-tint="del"');
  assert.equal(hl.argAttrs('new_string', '/w/a.txt'), ' data-hl="auto" data-tint="add"');
  assert.equal(hl.argAttrs('description', '/w/a.py'), '');
  assert.equal(hl.argAttrs('text', undefined), ' data-hl="code"');
  assert.equal(hl.argAttrs('sql', undefined), ' data-hl="code"');
  assert.equal(hl.textAttrs('/w/a.go'), ' data-hl="c"');
  assert.equal(hl.textAttrs(undefined), ' data-hl="auto"');
});

// Spans as [kind, their text] in this realm's arrays.
const runs = (a: { text: string, spans: Span[] }) => Array.from(a.spans, ([s, e, k]) => [k, a.text.slice(s, e)]);

test('ANSI: the codes go, their colours stay; bold brightens, 256 and 24-bit colours take the nearest of the 16', () => {
  const a = hl.ansiSplit('\x1b[31mred\x1b[0m plain \x1b[1;32mok\x1b[0m \x1b[38;2;224;165;68morange\x1b[39m \x1b[2mdim\x1b[0m \x1b[44mbg\x1b[49m'
    + ' \x1b[38;5;9mx\x1b[38;5;244mg\x1b[0m \x1b[4mu\x1b[24m\x1b[?25l');
  assert.equal(a.text, 'red plain ok orange dim bg xg u');
  assert.deepEqual(runs(a), [['a1', 'red'], ['a10', 'ok'], ['a3', 'orange'], ['dim', 'dim'], ['ab4', 'bg'], ['a9', 'x'], ['a8', 'g'], ['ul', 'u']]);
  assert.deepEqual(runs(hl.ansiSplit('plain')), []);
});

test('ANSI: a spinner\'s frames, each drawn over the last, leave the last', () => {
  assert.equal(hl.ansiSplit('a\n\x1b[999D\x1b[J◐ one\x1b[999D\x1b[J◓ two\ndone').text, 'a\n◓ two\ndone');
});

test('a <pre> with ANSI colours carries them, without the codes', () => {
  assert.equal(hl.preHtml('\x1b[31mx\x1b[0m y', ' data-hl="auto"', (t: string) => t), '<pre data-hl="auto" data-ansi="0,1,a1">x y</pre>');
  assert.equal(hl.preHtml('x', '', (t: string) => '[' + t + ']'), '<pre>[x]</pre>');
});

test('test and log output: passes green, failures and errors red, warnings yellow, info and stack frames dim', () => {
  const out = '✔ adds (0.5ms)\n✖ subtracts (1ms)\n  AssertionError [ERR_ASSERTION]: no\n      at TestContext.<anonymous> (file:///a.mjs:3:9)\nℹ pass 1\n'
    + '(node:1) ExperimentalWarning: x\n tests/a.py::test_b FAILED\nTest Files  1 failed | 2 passed (3)\n 0 failed';
  assert.deepEqual(shown(out, 'auto'), [['ok', '✔ adds (0.5ms)'], ['bad', '✖ subtracts (1ms)'], ['bad', '  AssertionError [ERR_ASSERTION]: no'],
    ['com', '      at TestContext.<anonymous> (file:///a.mjs:3:9)'], ['com', 'ℹ pass 1'], ['warn', '(node:1) ExperimentalWarning: x'], ['bad', 'FAILED'],
    ['bad', '1 failed'], ['ok', '2 passed']]);
});
