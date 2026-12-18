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
/** @param {string | undefined} t */
const clock = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
