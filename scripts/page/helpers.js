// The page's DOM and formatting helpers, inlined first: the other scripts use them as they load.
// An element of index.html, which has every id the script asks for.
/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** @param {unknown} s */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/**
 * @param {string} k
 * @param {string | number | null} [v]
 */
const store = (k, v) => { // the page's settings in localStorage: read with one argument, remove with null
  try { k = 'context-treemap:' + k; if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch {}
};
// A setting kept in the store and shown by a checkbox (`on`: its value while none is stored). The box saves it as it
// is clicked, and `changed` applies it: at once, on every click, and when sync() (as a dialog opens) finds that the
// other dialog changed it.
/**
 * @param {string} id the checkbox
 * @param {string} key
 * @param {boolean} on
 * @param {(checked: boolean) => void} changed
 * @returns {() => void} sync
 */
function storedToggle(id, key, on, changed) {
  const box = /** @type {HTMLInputElement} */ (byId(id)), stored = () => { const v = store(key); return v == null ? on : v === '1'; };
  box.checked = stored();
  box.onchange = () => { store(key, box.checked ? '1' : '0'); changed(box.checked); };
  changed(box.checked);
  return () => { const v = stored(); if (v !== box.checked) { box.checked = v; changed(v); } };
}
// A nonnegative integer index from a URL parameter, or null if absent or invalid.
/** @param {string | null} value */
function indexParam(value) {
  const n = value == null ? NaN : Number(value);
  return value?.trim() && Number.isSafeInteger(n) && n >= 0 ? n : null;
}
// A search's pattern, global for marking every match.
/** @param {string} q */
const searchRe = (q) => (q ? searchPattern(q, 'gi') : null);
// `text` escaped, with what `re` finds in it marked.
/**
 * @param {unknown} text
 * @param {RegExp | null} re
 */
function markText(text, re) {
  const s = String(text);
  if (!re) return esc(s);
  let out = '', last = 0;
  for (const m of s.matchAll(re)) { out += esc(s.slice(last, m.index)) + '<mark>' + esc(m[0]) + '</mark>'; last = m.index + m[0].length; }
  return out + esc(s.slice(last));
}
/** @param {string | undefined} t */
const clock = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
// The text of the live server's answer to `url`, or null: no answer within FETCH_MS (a server that hangs or is gone),
// or a status `accept` doesn't take (by default, any but 2xx).
const FETCH_MS = 10e3;
/**
 * @param {string} url
 * @param {(r: Response) => boolean} [accept]
 * @returns {Promise<string | null>}
 */
async function fetchText(url, accept = (r) => r.ok) {
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), FETCH_MS);
  try { const r = await fetch(url, { signal: abort.signal }); return accept(r) ? await r.text() : null; } catch { return null; } finally { clearTimeout(timer); }
}
// The JSON of the answer, or null as fetchText.
/**
 * @param {string} url
 * @returns {Promise<any>}
 */
const fetchJson = async (url) => { const text = await fetchText(url); return text == null ? null : JSON.parse(text); };
