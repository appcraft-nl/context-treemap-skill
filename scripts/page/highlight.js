// Syntax colours for the dialogs' texts. sectionHtml (content.js) says in each <pre> what it holds (data-hl: a language;
// "auto" to tell from a whole text, "code" from an argument that holds code or prose; data-tint: a whole edit's removed
// or added side), and highlightIn colours what it finds with the CSS Custom Highlight API: ranges over the text, so the
// markup, and the search's <mark>s in it, stay as markText wrote them. A small tokenizer, not a parser: comments,
// strings, numbers, keywords, a Read result's line numbers, diff lines, Markdown's marks and code fences, XML's tags,
// test and log lines; and the colours a command's ANSI codes give its output.

/** @typedef {[number, number, string]} HlSpan a coloured stretch of a text: start, end, kind (`hl-<kind>` in style.css) */

const HL_STR = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/.source;
// A JavaScript regex literal, where an operand starts: read as a string, so the quotes and backticks in it start none.
const HL_REGEX = /(?<=(?:[=(,:;!&|?{}[]|\breturn)\s*)\/(?![/*])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[dgimsuyv]*/.source;
const HL_NUM = /\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/.source;
// A Read result's (cat -n) line number and the tab or arrow after it; a line's start, after one if it has one.
const HL_GUT = /^ *\d+(?:\t|→)/.source;
const HL_LS = /(?:^|(?<=^ *\d+(?:\t|→)))/.source;
/** @param {string} s */
const hlWords = (s) => '\\b(?:' + s.replace(/ /g, '|') + ')\\b';
/**
 * A tokenizer: one pattern, a named group per kind, the first that matches at a place wins.
 * @param {[string, string | undefined][]} parts
 * @param {string} [flags] 'gmi' for a language whose keywords are in any case
 */
const hlPattern = (parts, flags = 'gm') => new RegExp(parts.filter(([, s]) => s).map(([k, s]) => '(?<' + k + '>' + s + ')').join('|'), flags);
/**
 * A programming language's: line numbers, comments, strings, numbers, keywords.
 * @param {{ com?: RegExp, str?: string, num?: false, kw?: string, flags?: string }} d
 */
const hlLang = (d) => hlPattern([['gut', HL_GUT], ['com', d.com?.source], ['str', d.str ?? HL_STR], ['num', d.num === false ? undefined : HL_NUM],
  ['kw', d.kw]], d.flags);
/** @type {Record<string, RegExp>} */
const HL_LANGS = {
  // JavaScript, TypeScript, Java, C#, C, C++, Go, Rust, Swift, Kotlin, PHP: one set of keywords, preprocessor lines, annotations.
  c: hlLang({ com: /\/\/.*|\/\*[\s\S]*?\*\//, str: HL_REGEX + '|' + HL_STR, kw: hlWords('abstract as async auto await bool boolean break byte case'
    + ' catch char class const constexpr continue default defer delete do double else enum explicit export extends extern false final finally'
    + ' float fn for friend from func function go if impl implements import in inline instanceof int interface internal let long match mut'
    + ' namespace new nil null nullptr operator override package private protected pub public readonly return sealed short signed sizeof static'
    + ' string struct super switch synchronized template this throw throws trait true try type typedef typename typeof undefined unsigned use'
    + ' using var virtual void volatile while yield')
    + /|^[ \t]*#[ \t]*(?:include|define|undef|ifn?def|if|elif|else|endif|pragma)\b|@[A-Za-z]\w*/.source }),
  py: hlLang({ com: /#.*/, str: /"""[\s\S]*?"""|'''[\s\S]*?'''|/.source + HL_STR, kw: hlWords('and as assert async await break class continue def del'
    + ' elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield') }),
  // Ruby: =begin…=end blocks, and symbols and key: labels as strings.
  rb: hlLang({ com: /#.*|^=begin[\s\S]*?^=end/, str: HL_STR + /|(?<![\w:]):[A-Za-z_]\w*[?!]?|\b[A-Za-z_]\w*:(?=\s)/.source, kw: hlWords('alias and'
    + ' attr_accessor attr_reader attr_writer begin break case class def defined do else elsif end ensure extend false for if in include lambda loop'
    + ' module next nil not or private proc protected public puts raise redo require require_relative rescue retry return self super then true'
    + ' undef unless until when while yield') }),
  // SQL: keywords (and common types and functions) in any case, '' inside a string.
  sql: hlLang({ com: /--.*|\/\*[\s\S]*?\*\//, str: /'(?:[^']|'')*'|"[^"\n]*"|`[^`\n]*`/.source, flags: 'gmi', kw: hlWords('all alter and as asc'
    + ' autoincrement avg begin between bigint blob boolean by cascade case cast char check coalesce commit constraint count create cross database'
    + ' date default delete desc distinct drop else end except exists false foreign from full grant group having if ilike in index inner insert'
    + ' integer intersect into is join key left like limit max min not null numeric offset on or order outer pragma primary real recursive'
    + ' references replace returning revoke right rollback schema select serial set sum table text then timestamp transaction trigger true union'
    + ' unique update using values varchar view when where with') }),
  json: hlLang({ kw: hlWords('true false null') }),
  conf: hlLang({ com: /(?<!\S)#.*/, kw: hlWords('true false null') }),
  css: hlLang({ com: /\/\*[\s\S]*?\*\//, kw: /@[\w-]+|!important/.source }),
  // HTML and XML: tags (with namespaces, declarations), the values in them and CDATA; the text between tags stays plain.
  html: hlLang({ com: /<!--[\s\S]*?-->/, num: false, str: /<!\[CDATA\[[\s\S]*?\]\]>|(?<=<[\w:.?!-][^<>]*=\s*)(?:"[^"]*"|'[^']*')/.source,
    kw: /<[?!]?\/?[\w:.-]+|(?<=<[\w:.?!\/-][^<>]*)[?\/]?>/.source }),
  // Test runs and logs: passes, failures and errors, warnings, and what only informs (ℹ lines, stack frames).
  log: hlPattern([['gut', HL_GUT], ['ok', /^[ \t]*(?:✔|✓|ok \d+|PASS\b).*|\bPASSED\b|\b\d+ pass(?:ed|ing)?\b/.source],
    ['bad', /^[ \t]*(?:✖|✗|×|not ok \d+|FAIL\b|\w*Error\b|Exit code [1-9]).*|\bFAILED\b|\b[1-9]\d* fail(?:ed|ing|ures?)?\b/.source],
    ['warn', /^[ \t]*(?:⚠|[Ww]arn(?:ing)?\b|WARN\b|\(node:\d+\) \w*Warning\b).*/.source], ['com', /^[ \t]*ℹ.*|^[ \t]+at \S.*/.source]]),
  // A diff's lines: a hunk's head, removed and added lines (not the ---/+++ file heads).
  diff: hlPattern([['hunk', /^@@.*/.source], ['del', /^-(?!-- ).*/.source], ['add', /^\+(?!\+\+ ).*/.source]]),
  // Markdown: code fences (coloured in their language), heads, quotes, list marks, inline code, bold, links, and tags
  // (a prompt's <system-reminder>, say).
  md: hlPattern([['gut', HL_GUT], ['fence', /^ {0,3}(?<tick>`{3,}|~{3,})[ \t]*(?<info>[\w+#.-]*)[^\n]*\n(?<body>[\s\S]*?)^ {0,3}\k<tick>[ \t]*$/.source],
    ['h', HL_LS + / {0,3}#{1,6}[ \t].*/.source], ['com', HL_LS + / {0,3}>.*/.source], ['mk', HL_LS + /[ \t]*(?:[-*+]|\d+[.)])(?=[ \t])/.source],
    ['code', /`[^`\n]+`/.source], ['em', /\*\*[^*\n]+\*\*/.source], ['link', /\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>()]+/.source],
    ['kw', /<\/?[A-Za-z][\w:-]*(?:\s[^<>\n]*)?\/?>/.source]]),
};
const HL_DIFF_HEAD = /^(?:diff --git |@@ .* @@|\+\+\+ |--- )/m;
// What prose quotes: code fences and inline code. Telltales in them say nothing about the text around them.
const HL_QUOTED = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$|`[^`\n]+`/gm;
// Lines that give a language away, for a text that does not name its own: the language with the most is the text's
// (a language may have several patterns, as SQL has one with its case ignored and one without). A line that ends in
// `;` is no telltale when it is a Markdown list item.
/** @type {[string, RegExp][]} */
const HL_GUESS = [
  ['py', /^[ \t]*(?:def|class) \w+.*:[ \t]*$|^[ \t]*(?:from [\w.]+ )?import [\w., ]+$|\bself\.\w|^[ \t]*(?:elif|except)\b|\bprint\(/gm],
  ['c', new RegExp(/\b(?:const|let|var) \w+ =|=>|\bfunction\s*\w*\s*\(|^(?![ \t]*(?:[-*+]|\d+[.)])[ \t])[^\n]*;[ \t]*$|\b(?:document|window|location|console|JSON|Math|Object|Array|Promise|navigator)\.\w/
    .source + /|\bawait \w|\b(?:public|private|protected|static)\s+[\w<>\[\], ]+\s+\w+\s*[(;=]|^[ \t]*#include\b|\bstd::|\bfn \w+\(|\bfunc\s*(?:\([^)\n]*\)\s*)?\w+\(|\b\w+ := /.source, 'gm')],
  ['log', /^[ \t]*(?:✔|✓|✖|✗|×|ℹ|ok \d+|not ok \d+|PASS\b|FAIL\b)|^[ \t]+at \S.*:\d+:\d+\)?$|\b\d+ (?:passed|failed)\b|^Exit code \d+|\b(?:PASSED|FAILED)\b|\(node:\d+\) \w*Warning/gm],
  ['rb', /^[ \t]*(?:def \w+[?!]?(?:\(.*\))?[ \t]*$|class \w+(?: < [\w:]+)?[ \t]*$|module \w+|end$|require(?:_relative)? ['"]|puts\b|attr_(?:accessor|reader|writer)\b)|\bdo \|[\w, ]+\||\.each\b/gm],
  ['sql', /^[ \t]*(?:select\s|insert\s+into\b|update\s+\w+\s+set\b|delete\s+from\b|create\s+(?:table|(?:unique\s+)?index|view|trigger)\b|alter\s+table\b|drop\s+(?:table|index|view)\b)/gmi],
  ['sql', /\b(?:FROM|JOIN) \w+|\bWHERE\b|\bGROUP BY\b|\bORDER BY\b|\bVALUES\s*\(|\bLIMIT \d+/gm],
  ['sh', /^[ \t]*(?:\$ )?(?:cd|ls|git|npm|npx|pnpm|node|python3?|echo|export|grep|sed|awk|cat|curl|mkdir|rm|cp|mv|chmod|brew|docker) |\|[ \t]*(?:grep|head|tail|sed|awk|xargs|wc|sort|jq)\b|^[ \t]*(?:fi|done|esac)$|\bthen$/gm],
];
// A file extension, file name or fence language, as one of the languages above.
/** @type {Record<string, string>} */
const HL_ALIAS = Object.assign(Object.create(null), {
  ...Object.fromEntries(('js mjs cjs jsx ts tsx mts cts javascript typescript java c h cc cpp cxx hpp hh cs csharp go rs rust swift kt kts scala php dart')
    .split(' ').map((x) => [x, 'c'])),
  rb: 'rb', ruby: 'rb', rake: 'rb', gemspec: 'rb', ru: 'rb', gemfile: 'rb', rakefile: 'rb', podfile: 'rb',
  sql: 'sql', psql: 'sql', pgsql: 'sql', mysql: 'sql', sqlite: 'sql', plsql: 'sql',
  py: 'py', python: 'py', sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', console: 'sh', dockerfile: 'sh', makefile: 'sh',
  json: 'json', jsonl: 'json', jsonc: 'c', yml: 'conf', yaml: 'conf', toml: 'conf', ini: 'conf', env: 'conf',
  css: 'css', scss: 'css', html: 'html', htm: 'html', xml: 'html', xsd: 'html', xsl: 'html', plist: 'html', csproj: 'html', svg: 'html',
  vue: 'html', svelte: 'html', md: 'md', markdown: 'md', diff: 'diff', patch: 'diff',
});

/**
 * What `text` shows coloured, read as `lang` (see data-hl above), in order.
 * @param {string} text
 * @param {string | null | undefined} lang
 * @returns {HlSpan[]}
 */
function spans(text, lang) {
  if (lang === 'auto') lang = bareLang(text) ?? guessLang(text, true) ?? 'md';
  else if (lang === 'code') lang = bareLang(text) ?? (/^\s*<[\w!?]/.test(text) ? 'html' : guessLang(text, false));
  if (lang === 'sh') return shellWithGutter(text);
  const re = lang ? HL_LANGS[lang] : null;
  if (!re) return [];
  /** @type {HlSpan[]} */
  const out = [];
  for (const m of text.matchAll(re)) {
    const g = m.groups ?? {}, k = Object.keys(g).find((k) => g[k] !== undefined);
    if (k === 'fence') { // a Markdown code fence: what it holds, in the language it names or looks like
      const at = m.index + m[0].indexOf('\n') + 1, body = g.body ?? '';
      for (const [s, e, kind] of spans(body, HL_ALIAS[(g.info ?? '').toLowerCase()] ?? bareLang(body) ?? guessLang(body, false))) out.push([s + at, e + at, kind]);
    } else if (k && m[0]) out.push([m.index, m.index + m[0].length, k]);
  }
  return out;
}

// Shell words have different roles depending on where a command starts. Keep heredoc bodies out of the shell lexer.
const SH_KEYWORDS = new Set('case do done elif else esac fi for function if in select then until while time coproc'.split(' '));
const SH_BUILTINS = new Set('alias bg bind break builtin cd command compgen complete continue declare dirs disown echo enable eval exec exit export false fc fg getopts hash help history jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return set shift shopt source test times trap true type typeset ulimit umask unalias unset wait'.split(' '));
const SH_TOKEN = /\r?\n|[ \t]+|\\[\s\S]|(?<![^\s;|&(){}<>])#[^\n]*|\(\((?:[^()]|\([^()]*\))*\)\)|<<<|<<-?|&>>|&>|>>|<>|>&|<&|>\||&&|\|\||;;|;&|\[\[|\]\]|!(?=\s)|[;|&(){}<>]|[A-Za-z_]\w*(?=\+?=)|\+=|=|--?[\w][\w-]*|[^\s'"`$\\;|&(){}<>=]+|./y;
const SH_DELIMITER = /[ \t]*((?:'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|\\[^\n]|[^\s'"\\;|&()<>])+)/y;
const SH_VARIABLE = /\$(?:\{(?:[^{}\\]|\\.)*\}|[A-Za-z_]\w*|[0-9@*#?$!_-])/y;

/** @param {string} text @param {number} at @param {number} depth @returns {HlSpan[]} */
function shellExpansion(text, at, depth) {
  SH_VARIABLE.lastIndex = at;
  const variable = SH_VARIABLE.exec(text);
  if (variable) return [[at, SH_VARIABLE.lastIndex, 'var']];
  if (depth >= 12 || !(text.startsWith('$(', at) || text[at] === '`')) return [];
  const backtick = text[at] === '`', start = at + (backtick ? 1 : 2);
  if (text.startsWith('$((', at)) {
    const end = text.indexOf('))', at + 3);
    return end < 0 ? [] : [[at, end + 2, 'var']];
  }
  let nesting = 1, end = start;
  for (; end < text.length; end++) {
    const c = text[end];
    if (c === '\\') { end++; continue; }
    if (backtick && c === '`') break;
    if (c === '"' || c === "'") {
      const quoted = shellQuoted(text, end, depth + 1);
      end = quoted[quoted.length - 1][1] - 1;
    } else if (!backtick && c === '(') nesting++;
    else if (!backtick && c === ')' && --nesting === 0) break;
  }
  if (end === text.length || end > text.length) return [];
  return [[at, start, 'op'], ...shellSpans(text.slice(start, end), depth + 1).map(([s, e, k]) => /** @type {HlSpan} */ ([start + s, start + e, k])), [end, end + 1, 'op']];
}

/** @param {string} text @param {number} at @param {number} depth @returns {[HlSpan, ...HlSpan[]]} */
function shellQuoted(text, at, depth) {
  const quote = text[at];
  /** @type {HlSpan[]} */
  const result = [];
  let start = at, i = at + 1;
  for (; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === quote) { i++; break; }
    if (quote === '"' && (text[i] === '$' || text[i] === '`')) {
      const expansion = shellExpansion(text, i, depth);
      if (!expansion.length) continue;
      if (start < i) result.push([start, i, 'str']);
      result.push(...expansion);
      i = expansion[expansion.length - 1][1] - 1;
      start = i + 1;
    }
  }
  if (start < Math.min(i, text.length)) result.push([start, Math.min(i, text.length), 'str']);
  return /** @type {[HlSpan, ...HlSpan[]]} */ (result);
}

/** @typedef {{ delimiter: string, quoted: boolean, tabs: boolean, headerStart: number, headerEnd?: number }} HereDoc */

/** @param {string} header @param {string} delimiter @param {string} body */
function heredocLang(header, delimiter, body) {
  // Git's -F/--file takes the commit message from stdin when its argument is a dash.
  const commit = /(?:^|[|;])\s*(?:(?:env|sudo|command)\s+|\w+=\S+\s+)*(?:[\w./-]+\/)?git(?:\s+(?:-C|-c|--git-dir|--work-tree)\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?)*\s+commit(?=\s|$)/.exec(header);
  if (commit) {
    const args = header.slice(commit.index + commit[0].length).match(/(?:"[^"\n]*"|'[^'\n]*'|\\.|[^\s"'\\<>|;&])+/g) ?? [];
    const dash = /^(?:-|"-"|'-')$/;
    if (args.some((arg, i) => (arg === '-F' || arg === '--file') && dash.test(args[i + 1]) || /^(?:-F|--file=)(?:-|"-"|'-')$/.test(arg))) return 'md';
  }
  // An interpreter reading stdin is a stronger clue than a destination file or a conventional delimiter name.
  const interpreter = /(?:^|[|;])\s*(?:(?:env|sudo|command)\s+|\w+=\S+\s+)*(?:[\w./-]+\/)?(python(?:3(?:\.\d+)?)?|node|ruby|psql|mysql|sqlite3|bash|sh|zsh)\b/.exec(header)?.[1];
  if (interpreter) return interpreter.startsWith('python') ? 'py' : interpreter === 'node' ? 'c' : interpreter === 'sqlite3' ? 'sql' : HL_ALIAS[interpreter];
  const destination = /(?:^|[^<>])>>?[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;|&<>]+))/.exec(header);
  return langOf(destination?.[1] ?? destination?.[2] ?? destination?.[3]) ?? HL_ALIAS[delimiter.toLowerCase()] ?? bareLang(body) ?? guessLang(body, false);
}

/** @param {string} body @param {string} header @param {HereDoc} doc @param {number} depth @returns {HlSpan[]} */
function heredocSpans(body, header, doc, depth) {
  const lang = heredocLang(header, doc.delimiter, body);
  const base = lang === 'sh' ? shellSpans(body, depth + 1) : lang ? spans(body, lang) : body.length ? /** @type {HlSpan[]} */ ([[0, body.length, 'str']]) : [];
  if (doc.quoted) return base;
  // Shell expands parameters and substitutions in an unquoted heredoc, even inside the embedded language's quotes.
  /** @type {HlSpan[]} */
  const expansions = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    if (body[i] !== '$' && body[i] !== '`') continue;
    const found = shellExpansion(body, i, depth);
    if (found.length) { expansions.push(...found); i = found[found.length - 1][1] - 1; }
  }
  // Split embedded tokens around shell expansions so the ranges never compete for the same foreground color.
  /** @type {HlSpan[]} */
  const out = [];
  let next = 0;
  for (const [s, e, k] of base) {
    let start = s;
    while (next < expansions.length && expansions[next][1] <= s) out.push(expansions[next++]);
    while (next < expansions.length && expansions[next][0] < e) {
      const expansion = expansions[next];
      if (start < expansion[0]) out.push([start, expansion[0], k]);
      start = Math.max(start, expansion[1]);
      if (expansion[1] > e) break;
      out.push(expansion); next++;
    }
    if (start < e) out.push([start, e, k]);
  }
  out.push(...expansions.slice(next));
  return out.sort((a, b) => a[0] - b[0]);
}

/** @param {string} text @param {number} [depth] @returns {HlSpan[]} */
function shellSpans(text, depth = 0) {
  if (depth > 12) return [];
  /** @type {HlSpan[]} */
  const out = [];
  /** @type {HereDoc[]} */
  const pending = [];
  let i = 0, command = true, redirect = false, assignment = false, headerStart = 0, expectsIn = false, loopVar = false;
  while (i < text.length) {
    const at = i;
    SH_TOKEN.lastIndex = i;
    const token = SH_TOKEN.exec(text)?.[0] ?? text[i];
    i += token.length;
    if (/^\r?\n$/.test(token)) {
      for (const doc of pending) {
        const header = text.slice(doc.headerStart, doc.headerEnd ?? at);
        const start = i;
        while (i < text.length) {
          const end = text.indexOf('\n', i), stop = end < 0 ? text.length : end;
          const line = text.slice(i, stop).replace(/\r$/, ''), name = doc.tabs ? line.replace(/^\t+/, '') : line;
          if (name === doc.delimiter) {
            for (const [s, e, k] of heredocSpans(text.slice(start, i), header, doc, depth)) out.push([start + s, start + e, k]);
            if (name.length) out.push([i + line.length - name.length, i + line.length, 'delimiter']);
            i = end < 0 ? text.length : end + 1;
            break;
          }
          i = end < 0 ? text.length : end + 1;
          if (i === text.length) for (const [s, e, k] of heredocSpans(text.slice(start), header, doc, depth)) out.push([start + s, start + e, k]);
        }
      }
      pending.length = 0; headerStart = i; command = true; redirect = assignment = false;
      continue;
    }
    if (/^[ \t]+$/.test(token)) { if (assignment) assignment = false; continue; }
    if (token.startsWith('#') && (at === 0 || /[\s;|&(){}<>]/.test(text[at - 1]))) { out.push([at, i, 'com']); continue; }
    if (token.startsWith('\\')) { if (token !== '\\\n') out.push([at, i, 'str']); continue; }
    if (token === '<<' || token === '<<-') {
      out.push([at, i, 'op']);
      SH_DELIMITER.lastIndex = i;
      const match = SH_DELIMITER.exec(text);
      if (match) {
        const raw = match[1]; i = SH_DELIMITER.lastIndex;
        const delimiter = raw.replace(/'([^']*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|\\(.)/g, (_, single, double, escaped) => single ?? double?.replace(/\\([\\"$`])/g, '$1') ?? escaped);
        pending.push({ delimiter, quoted: raw !== delimiter, tabs: token === '<<-', headerStart });
        out.push([i - raw.length, i, 'delimiter']);
      }
      continue;
    }
    if (token === '"' || token === "'") {
      const quoted = shellQuoted(text, at, depth); out.push(...quoted); i = quoted[quoted.length - 1][1];
    } else if (token === '$' || token === '`') {
      const expansion = shellExpansion(text, at, depth);
      if (expansion.length) { out.push(...expansion); i = expansion[expansion.length - 1][1]; }
    } else if (token.startsWith('((')) {
      out.push([at, i, 'var']); command = false; continue;
    } else if (token === '!' || /^(?:[;|&(){}<>]|\[\[|\]\])/.test(token)) {
      out.push([at, i, 'op']);
      if (token === ';' || token === '&&' || token === '||' || token === '&') {
        for (const doc of pending) if (doc.headerEnd === undefined) doc.headerEnd = at;
        headerStart = i;
      }
      if (/^(?:[<>]|&>)/.test(token)) redirect = true;
      else { command = !/^(?:\)|\]|\})/.test(token); assignment = redirect = false; }
      continue;
    } else if (command && !redirect && SH_KEYWORDS.has(token)) {
      out.push([at, i, 'kw']);
      expectsIn = /^(?:for|select|case)$/.test(token);
      loopVar = token === 'for' || token === 'select';
      command = !(expectsIn || token === 'function'); continue;
    } else if (token === 'in' && expectsIn) { out.push([at, i, 'kw']); expectsIn = false; continue; }
    else if (loopVar && /^[A-Za-z_]\w*$/.test(token)) { out.push([at, i, 'var']); loopVar = false; continue; }
    else if (/^[A-Za-z_]\w*$/.test(token) && /^\+?=/.test(text.slice(i, i + 2))) {
      out.push([at, i, 'var']); assignment = true; continue;
    } else if (token === '=' || token === '+=') { out.push([at, i, 'op']); continue; }
    else if (/^--?[\w]/.test(token)) out.push([at, i, 'flag']);
    else if (command && !redirect && !assignment) out.push([at, i, SH_BUILTINS.has(token) ? 'builtin' : 'cmd']);
    else if (/^\d+(?:\.\d+)?$/.test(token)) out.push([at, i, 'num']);
    if (redirect) redirect = false;
    else if (!assignment) command = false;
  }
  return out;
}

// Read results have line-number prefixes. Strip them for shell lexing, including heredoc delimiters, and map back.
/** @param {string} text @returns {HlSpan[]} */
function shellWithGutter(text) {
  const lines = text.split('\n');
  if (!lines[0].match(new RegExp(HL_GUT)) || !lines.every((line) => !line || line.match(new RegExp(HL_GUT)))) return shellSpans(text);
  const plain = lines.map((line) => line.replace(new RegExp(HL_GUT), ''));
  const tokens = shellSpans(plain.join('\n'));
  /** @type {HlSpan[]} */
  const out = [];
  let at = 0, offset = 0, next = 0;
  for (let n = 0; n < lines.length; n++) {
    const prefix = lines[n].length - plain[n].length, end = at + plain[n].length;
    if (prefix) out.push([offset, offset + prefix, 'gut']);
    while (next < tokens.length && tokens[next][0] < end) {
      const [s, e, k] = tokens[next];
      if (e > at) out.push([offset + prefix + Math.max(s - at, 0), offset + prefix + Math.min(e, end) - at, k]);
      if (e > end) break;
      next++;
    }
    at = end + 1; offset += lines[n].length + 1;
  }
  return out;
}
// What a text that names no language is, when it is one thing throughout: a diff, JSON, an XML or HTML document.
/** @param {string} text */
function bareLang(text) {
  if (HL_DIFF_HEAD.test(text)) return 'diff';
  if (/^\s*[[{]/.test(text)) try { JSON.parse(text); return 'json'; } catch {}
  if (/^\s*<(?:\?xml|!DOCTYPE|html|svg)\b/i.test(text)) return 'html';
  return null;
}
/**
 * The language whose telltale lines `text` has most of, if it has enough of them.
 * @param {string} text
 * @param {boolean} sure several telltales outside what it quotes, for a whole text (often prose); else one, for an
 *   argument that holds code
 */
function guessLang(text, sure) {
  const own = sure ? text.replace(HL_QUOTED, '') : text;
  /** @type {Record<string, number>} */
  const count = {};
  for (const [lang, re] of HL_GUESS) for (const _ of own.matchAll(re)) count[lang] = (count[lang] ?? 0) + 1;
  let best = null, top = 0;
  for (const [lang, n] of Object.entries(count)) if (n > top) { best = lang; top = n; }
  return top >= (sure ? Math.max(2, text.split('\n').length / 8) : 1) ? best : null;
}
// A file's language, by its extension or, without one, its name (Dockerfile, Makefile).
/** @param {unknown} path */
function langOf(path) {
  if (typeof path !== 'string') return null;
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return HL_ALIAS[name.slice(name.lastIndexOf('.') + 1)] ?? null;
}
// A call's argument in a <pre>, by its name: [its language (null: the call's file's), its tint]. A command is shell; a
// file's text (Write, Edit) is in that file's language, and what an edit replaces and what it puts in its place are
// tinted as a diff's removed and added lines; code to run (a browser's javascript_exec text, say) is guessed. Other
// arguments are prose.
/** @type {Record<string, [string | null, string?]>} */
const HL_ARGS = Object.assign(Object.create(null), { command: ['sh'], content: [null], new_source: [null], old_string: [null, 'del'],
  new_string: [null, 'add'], text: ['code'], code: ['code'], sql: ['code'], script: ['code'], expression: ['code'], function: ['code'] });
/**
 * @param {string} key
 * @param {unknown} path the call's file_path
 */
function argAttrs(key, path) {
  const a = HL_ARGS[key];
  if (!a) return '';
  return ' data-hl="' + (a[0] ?? langOf(path) ?? 'auto') + '"' + (a[1] ? ' data-tint="' + a[1] + '"' : '');
}
// A text in a <pre>: a call's result is in its file's language, if it has one; any other text tells from what it holds.
/** @param {unknown} path */
function textAttrs(path) { return ' data-hl="' + (langOf(path) ?? 'auto') + '"'; }

// ---------- ANSI escape codes: a command's output that colours itself ----------
// An escape sequence: CSI (ESC [ parameters final), OSC (ESC ] … BEL or ESC \), or ESC and one character. Its copy in
// content.mjs (ANSI) keeps the codes out of summary lines.
const HL_ESC = /\x1b(?:\[([0-9;?]*)[ -\/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
// The 16 colours as xterm draws them, to find the nearest to a 256-colour or 24-bit one.
const HL_RGB16 = [[0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0], [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229],
  [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0], [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255]];
/** @param {number[]} rgb */
function nearest16(rgb) {
  let best = -1, d = Infinity;
  HL_RGB16.forEach((c, i) => { const x = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2; if (x < d) { d = x; best = i; } });
  return best;
}
// One of the 16 for a 256-colour index: the 16 themselves, a 6×6×6 cube, 24 greys.
/** @param {number} n */
function color256(n) {
  if (n < 16) return n;
  if (n >= 232) { const g = 8 + 10 * (n - 232); return nearest16([g, g, g]); }
  const L = [0, 95, 135, 175, 215, 255], i = n - 16;
  return nearest16([L[Math.floor(i / 36)], L[Math.floor(i / 6) % 6], L[i % 6]]);
}
/**
 * `text` without its escape codes, and the colours its SGR codes gave it as spans: `a<n>` a foreground and `ab<n>` a
 * background (n one of the 16), `dim`, `ul`. Bold brightens the 8 plain colours, as terminals do. Cursor moves are
 * dropped, except that an erase after a move back (a spinner's next frame), or of the whole line, erases the line so far.
 * @param {string} text
 * @returns {{ text: string, spans: HlSpan[] }}
 */
function ansiSplit(text) {
  if (!text.includes('\x1b')) return { text, spans: [] };
  /** @type {HlSpan[]} */
  let spans = [];
  let out = '', last = 0, fg = -1, bg = -1, bold = false, dim = false, ul = false, back = false;
  /** @param {string} s */
  const add = (s) => {
    if (!s) return;
    const at = out.length, f = fg >= 0 ? (bold && fg < 8 ? fg + 8 : fg) : bold ? 15 : -1;
    out += s; back = false;
    if (f >= 0) spans.push([at, out.length, 'a' + f]); else if (dim) spans.push([at, out.length, 'dim']);
    if (bg >= 0) spans.push([at, out.length, 'ab' + bg]);
    if (ul) spans.push([at, out.length, 'ul']);
  };
  for (const m of text.matchAll(HL_ESC)) {
    add(text.slice(last, m.index));
    last = m.index + m[0].length;
    const fin = m[2];
    if (fin === 'D' || fin === 'G') back = true;
    else if ((fin === 'J' || fin === 'K') && (back || m[1] === '2')) {
      const cut = out.lastIndexOf('\n') + 1;
      out = out.slice(0, cut);
      spans = spans.filter((s) => s[0] < cut).map(([s, e, k]) => [s, Math.min(e, cut), k]);
    } else if (fin === 'm') {
      const p = (m[1] || '0').split(';').map(Number);
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === 0) { fg = bg = -1; bold = dim = ul = false; }
        else if (c === 1) bold = true; else if (c === 2) dim = true; else if (c === 22) bold = dim = false;
        else if (c === 4) ul = true; else if (c === 24) ul = false;
        else if (c >= 30 && c <= 37) fg = c - 30; else if (c >= 90 && c <= 97) fg = c - 82; else if (c === 39) fg = -1;
        else if (c >= 40 && c <= 47) bg = c - 40; else if (c >= 100 && c <= 107) bg = c - 92; else if (c === 49) bg = -1;
        else if (c === 38 || c === 48) { // 5;n (256 colours) or 2;r;g;b (24-bit)
          const n = p[i + 1] === 5 ? color256(p[i + 2]) : p[i + 1] === 2 ? nearest16(p.slice(i + 2, i + 5)) : -1;
          i += p[i + 1] === 5 ? 2 : p[i + 1] === 2 ? 4 : 0;
          const v = Number.isInteger(n) && n >= 0 && n < 16 ? n : -1;
          if (c === 38) fg = v; else bg = v;
        }
      }
    }
  }
  add(text.slice(last));
  return { text: out, spans };
}
/**
 * A text's <pre>, as sectionHtml writes it: `attrs` (argAttrs, textAttrs), the text without its ANSI codes and marked by
 * `mark`, and the colours the codes gave it (data-ansi: start,end,kind of each), which highlightIn paints instead of
 * its own.
 * @param {string} text
 * @param {string} attrs
 * @param {(text: string) => string} mark
 */
function preHtml(text, attrs, mark) {
  const a = ansiSplit(text);
  return '<pre' + attrs + (a.spans.length ? ' data-ansi="' + a.spans.map((s) => s.join(',')).join(' ') + '"' : '') + '>' + mark(a.text) + '</pre>';
}

// Texts longer than this stay plain: a range per token would cost more than the colours are worth.
const HL_MAX = 200000;
// The ranges each container's <pre>s were coloured with, taken out of their highlights when it is coloured again.
/** @type {Map<Element, [Range, string][]>} */
const hlPainted = new Map();
// Colour the <pre data-hl> (or data-ansi) in `el`, after its innerHTML was set; a browser without the Highlight API shows them plain.
/** @param {Element} el */
function highlightIn(el) {
  if (typeof CSS === 'undefined' || !CSS.highlights) return;
  for (const [r, k] of hlPainted.get(el) ?? []) CSS.highlights.get('hl-' + k)?.delete(r);
  /** @type {[Range, string][]} */
  const ranges = [];
  for (const pre of el.querySelectorAll('pre')) {
    const { hl, tint, ansi } = pre.dataset, text = pre.textContent ?? '';
    if (!(hl || tint || ansi) || text.length > HL_MAX) continue;
    /** @type {HlSpan[]} */
    const list = ansi ? ansi.split(' ').map((x) => { const [s, e, k] = x.split(','); return [Number(s), Number(e), k]; }) : spans(text, hl);
    if (tint) list.push([0, text.length, tint]);
    ranges.push(...rangesIn(pre, list));
  }
  for (const [r, k] of ranges) {
    let h = CSS.highlights.get('hl-' + k);
    if (!h) CSS.highlights.set('hl-' + k, h = new Highlight());
    h.add(r);
  }
  hlPainted.set(el, ranges);
}
// The ranges of `list`, whose offsets count the characters of `pre`'s text across the nodes (marks) it is split into.
/**
 * @param {Element} pre
 * @param {HlSpan[]} list
 * @returns {[Range, string][]}
 */
function rangesIn(pre, list) {
  /** @type {Text[]} */
  const nodes = [];
  /** @type {number[]} */
  const starts = [];
  const walk = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  for (let n = 0, t = walk.nextNode(); t; t = walk.nextNode()) { nodes.push(/** @type {Text} */ (t)); starts.push(n); n += t.nodeValue?.length ?? 0; }
  if (!nodes.length) return [];
  /** @param {number} off @returns {[Text, number]} */
  const at = (off) => {
    let lo = 0, hi = nodes.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; }
    return [nodes[lo], off - starts[lo]];
  };
  return list.map(([s, e, k]) => { const r = new Range(); r.setStart(...at(s)); r.setEnd(...at(e)); return [r, k]; });
}
