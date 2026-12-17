// The page's subagents: which view it shows, the header's picker and the agents behind the breadcrumbs.
// page() (lib/page.mjs) inlines this ahead of client.js, so its state exists before client.js first draws; its functions
// call client.js's helpers (byId, esc, hashFor) only once the page runs.
/** @type {string | null} */
let shownAgent = null;
/** @type {EventSource | null} */
let events = null; // the shown view's stream (see connect in client.js)
// The agent `id` and the agents that started it, outermost first ([] for the session).
/**
 * @param {string | null} id
 * @returns {AgentOption[]}
 */
function agentChain(id) {
  /** @type {AgentOption[]} */
  const chain = [];
  for (let a = DATA.agents.find((x) => x.id === id); a && !chain.includes(a); a = DATA.agents.find((x) => x.id === a?.parent)) chain.unshift(a);
  return chain;
}
// "main" is what Claude Code's agent switcher calls the session itself.
const mainTitle = () => 'The main session' + (DATA.project ? ' — ' + DATA.project : '');
/** @param {string | undefined} id */
const agentAttr = (id) => (LIVE && id ? ' data-agent="' + esc(id) + '"' : '');
// How the picker names the session or a subagent: its model, effort and context now, and whether an agent still runs.
/**
 * @param {string} name
 * @param {MainOption} o
 * @param {boolean} [finished] a subagent's status
 */
const optionText = (name, o, finished) => [name, o.model, o.effort, o.usage, finished == null ? '' : finished ? 'finished' : 'running'].filter(Boolean).join(' · ');
// The header's picker: the session, then each subagent. On the live page once the session has a subagent; until then,
// and on a static page, the session's line as text.
function agentPicker() {
  const el = /** @type {HTMLSelectElement} */ (byId('agent')), text = byId('view');
  el.hidden = !LIVE || !DATA.agents?.length;
  text.hidden = !el.hidden;
  if (el.hidden) { text.textContent = optionText('main', DATA.main); text.title = mainTitle(); return; }
  el.innerHTML = '<option value="" title="' + esc(mainTitle()) + '">' + esc(optionText('main', DATA.main)) + '</option>'
    + DATA.agents.map((a) => '<option value="' + esc(a.id) + '" title="' + esc(a.description) + '">'
    + '\u00a0\u00a0'.repeat(a.depth - 1) + (a.depth > 1 ? '↳ ' : '') // nested under the agent that started it
    + esc(optionText(a.name, a, a.finished)) + '</option>').join(''); // no ✓: the browser marks the selected one
  el.value = shownAgent ?? '';
  el.title = DATA.viewNote || 'The main session, or one of its subagents';
}
// client.js's byId is declared after this file runs.
/** @type {HTMLSelectElement} */ (document.getElementById('agent')).onchange = (e) => showAgent(/** @type {HTMLSelectElement} */ (e.target).value || null);
// Switch to a subagent (null: the session), at the top of its treemap; applyHash connects to its stream.
/** @param {string | null} id */
function showAgent(id) { location.hash = hashFor([], id); }
