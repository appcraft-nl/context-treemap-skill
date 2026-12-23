// JSON as a tree, for the dialogs' JSON whose strings hold Markdown, code or JSON of their own: escaped in one long
// line, those read badly. sectionHtml (content.js) draws such JSON with jsonTreeHtml, unless the dialog's "raw JSON"
// is on: every key a label, a string as its text (of more than a line, in its own <pre>, coloured as what it holds), a
// string that holds an object or array as a tree of its own.

// How deep strings that hold JSON are opened, one in another.
const JSON_DEPTH = 8;
/**
 * `s` parsed, if it is the JSON of an object or array and nothing else.
 * @param {string} s
 * @returns {object | undefined}
 */
function jsonIn(s) {
  if (!/^\s*[[{]/.test(s)) return undefined;
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : undefined; } catch { return undefined; }
}
/**
 * A sequence of complete JSON objects or arrays, with optional whitespace between them.
 * @param {string} text
 * @returns {object[] | undefined}
 */
function jsonSequence(text) {
  const entries = [];
  let start = 0, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (depth === 0) {
      if (/\s/.test(c)) continue;
      if (c !== '{' && c !== '[') return undefined;
      start = i;
    }
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) {
      const entry = jsonIn(text.slice(start, i + 1));
      if (!entry) return undefined;
      entries.push(entry);
    }
  }
  return depth === 0 && entries.length > 1 ? entries : undefined;
}
/**
 * Whether `v` holds a string the tree draws on its own: of more than a line, or holding JSON.
 * @param {unknown} v
 * @param {number} [depth] how many strings holding JSON `v` is in
 * @returns {boolean}
 */
function jsonNeedsTree(v, depth = 0) {
  if (typeof v === 'string') return v.includes('\n') || (depth < JSON_DEPTH && jsonIn(v) !== undefined);
  return !!v && typeof v === 'object' && Object.values(v).some((x) => jsonNeedsTree(x, depth));
}
// A string's <pre>, by its key: a command is shell; a file's text and an edit's sides are in the file's language (and
// tinted), as a call's arguments are (argAttrs); anything else is told from what it holds, as a whole text is.
/**
 * @param {string | null} key
 * @param {unknown} path
 */
const jsonStringAttrs = (key, path) => (key != null && HL_ARGS[key] && HL_ARGS[key][0] !== 'code' ? argAttrs(key, path) : ' data-hl="auto"');
/**
 * An object or array: a row per entry, labelled by its key (an array's: [index]). A one-line value sits beside its
 * label: a string as plain text, anything else as JSON (an empty string too, to show it). Below its label come a
 * string of more than a line, in its own <pre>; an object or array with nothing to open, as JSON; and one with
 * something to open, or JSON in a string, as a tree of its own.
 * @param {object} value
 * @param {(text: string) => string} mark the search's marks, and escaping
 * @param {unknown} path the file the text is about: the call's file_path, or an object's own path or file_path
 * @param {number} [depth] how many strings holding JSON `value` is in
 * @returns {string}
 */
function jsonTreeHtml(value, mark, path, depth = 0) {
  const list = Array.isArray(value);
  const own = /** @type {Record<string, unknown>} */ (value);
  if (!list) path = [own.file_path, own.path].find((p) => typeof p === 'string') ?? path;
  let out = '';
  for (const [k, v] of Object.entries(value)) {
    const key = list ? null : k, label = mark(key ?? '[' + k + ']');
    const inner = typeof v === 'string' && depth < JSON_DEPTH ? jsonIn(v) : undefined;
    if (inner) { out += '<code>' + label + '<span class="jnote">JSON in a string</span></code>' + jsonTreeHtml(inner, mark, path, depth + 1); continue; }
    if (typeof v === 'string' && v.includes('\n')) { out += '<code>' + label + '</code>' + preHtml(v, jsonStringAttrs(key, path), mark); continue; }
    if (v && typeof v === 'object' && Object.keys(v).length) {
      out += '<code>' + label + '</code>' + (jsonNeedsTree(v, depth) ? jsonTreeHtml(v, mark, path, depth) : preHtml(JSON.stringify(v, null, 2), ' data-hl="json"', mark));
      continue;
    }
    out += '<div class="jrow"><code>' + label + '</code>'
      + (typeof v === 'string' && v ? preHtml(v, ' class="jv"', mark) : preHtml(JSON.stringify(v), ' class="jv" data-hl="json"', mark)) + '</div>';
  }
  return '<div class="kv jt">' + out + '</div>';
}
