// The page's sessions and subagents: the header's picker and the agents behind the breadcrumbs. Function declarations
// only, which hoist: client.js keeps the view the page shows (shownSession, shownAgent) and runs the page, so the order
// the two files are inlined in does not matter.
// The earlier session `id`, as the picker lists it.
/** @param {string | null} id */
function sessionOption(id) { return id == null ? undefined : DATA.sessions.find((s) => s.id === id); }
// The agent `id` of the session shown and the agents that started it, outermost first ([] for the session).
/**
 * @param {string | null} id
 * @returns {PickerAgent[]}
 */
function agentChain(id) {
  const agents = shownSession == null ? DATA.agents : sessionOption(shownSession)?.agents ?? [];
  /** @type {PickerAgent[]} */
  const chain = [];
  for (let a = agents.find((x) => x.id === id); a && !chain.includes(a); a = agents.find((x) => x.id === a?.parent)) chain.unshift(a);
  return chain;
}
// How the picker and the breadcrumbs name an earlier session: when it started and its first prompt.
/** @param {SessionOption} s */
function sessionName(s) {
  const time = s.time ? new Date(s.time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return [time, s.prompt].filter(Boolean).join(' — ');
}
/** @param {number} bytes */
function fileSize(bytes) { return bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1e3)) + ' kB'; }
// "main" is what Claude Code's agent switcher calls the session itself.
function mainTitle() { return 'The main session' + (DATA.project ? ' — ' + DATA.project : ''); }
/** @param {string | undefined} id */
function agentAttr(id) { return LIVE && id ? ' data-agent="' + esc(id) + '"' : ''; }
// How the picker names the session or a subagent: its model, effort and context now, and whether an agent still runs.
/**
 * @param {string} name
 * @param {MainOption} o
 * @param {boolean} [finished] a subagent's status
 */
function optionText(name, o, finished) { return [name, o.model, o.effort, o.usage, finished == null ? '' : finished ? 'finished' : 'running'].filter(Boolean).join(' · '); }
// An option's value: the view it shows, as the URL hash names it.
/**
 * @param {string | null} session
 * @param {string | null} agent
 */
function viewValue(session, agent) { return String(new URLSearchParams({ ...(session && { session }), ...(agent && { agent }) })); }
// The view shown, as viewValue names it: '' for the current session itself.
function shownView() { return viewValue(shownSession, shownAgent); }
/**
 * @param {string | null} session
 * @param {PickerAgent} a
 * @param {string} text
 */
function agentOption(session, a, text) {
  return '<option value="' + esc(viewValue(session, a.id)) + '" title="' + esc(a.description) + '">'
    + '\u00a0\u00a0'.repeat(a.depth) + '↳ ' + esc(text) + '</option>'; // under its session, a nested one under the agent that started it
}
// A subagent's name and task, as Claude Code's agent switcher shows them.
/** @param {PickerAgent} a */
function agentName(a) { return a.description ? a.name + ' — ' + a.description : a.name; }
// The header's picker: the session (main) and each of its subagents, then the project's earlier sessions, each with
// its subagents. On the live page once there is more than the session to pick; until then, and on a static page, the
// session's line as text.
function agentPicker() {
  const el = /** @type {HTMLSelectElement} */ (byId('agent')), text = byId('view');
  el.hidden = !LIVE || !(DATA.agents.length || DATA.sessions.length);
  text.hidden = !el.hidden;
  if (el.hidden) { text.textContent = optionText('main', DATA.main); text.title = mainTitle(); return; }
  el.innerHTML = '<optgroup label="Current session"><option value="" title="' + esc(mainTitle()) + '">' + esc(optionText('main', DATA.main)) + '</option>'
    // no ✓: the browser marks the selected one
    + DATA.agents.map((a) => agentOption(null, a, optionText(agentName(a), a, a.finished))).join('') + '</optgroup>'
    + sessionGroup('Other open sessions', DATA.sessions.filter(s => s.open))
    + sessionGroup('Earlier sessions', DATA.sessions.filter(s => !s.open));
  el.value = shownView();
  el.title = (DATA.viewNote || 'The main session, other open sessions, earlier sessions, and their subagents') + ' (S)';
}
/** @param {string} label @param {SessionOption[]} sessions */
function sessionGroup(label, sessions) {
  if (!sessions.length) return '';
  return '<optgroup label="' + label + '">' + sessions.map((s) => '<option value="' + esc(viewValue(s.id, null)) + '" title="'
    + esc((s.open ? 'An open session of this project, live' : 'An earlier session of this project, not live') + ' · its transcript is ' + fileSize(s.size)) + '">' + esc(sessionName(s)) + '</option>'
    + s.agents.map((a) => agentOption(s.id, a, agentName(a))).join('')).join('') + '</optgroup>';
}
// Switch to a subagent of the session shown (null: the session itself), at the top of its treemap; applyHash connects
// to its stream.
/** @param {string | null} id */
function showAgent(id) { showView(shownSession, id); }
/**
 * @param {string | null} session
 * @param {string | null} agent
 */
function showView(session, agent) {
  const q = new URLSearchParams(viewValue(session, agent));
  if (transcriptShown) q.set('transcript', '1'); // the transcript stays open, for the view switched to
  location.hash = '#' + q;
}
