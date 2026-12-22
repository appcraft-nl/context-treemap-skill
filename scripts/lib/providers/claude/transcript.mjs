import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getOrInsert, walkFiles } from '../../util.mjs';
/** @import { Subagent } from '../../types.js' */
/** @import { Block, Entry } from './types.js' */

// Transcripts: finding the session's, reading them as JSONL, following /clear, and what their entries hold.
export const projectsRoot = join(homedir(), '.claude', 'projects');
/**
 * @param {string} cwd
 * @returns {string}
 */
export const projectDir = (cwd) => join(projectsRoot, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
/**
 * @param {string} dir
 * @returns {string[]}
 */
export const jsonlFiles = (dir) => [...walkFiles(dir, (e) => e.isDirectory() || e.name.endsWith('.jsonl'))];
/** @returns {string | null} */
export function sessionTranscript(id = process.env.CLAUDE_CODE_SESSION_ID) {
  if (!id || id.includes('/') || id.includes('\\') || !existsSync(projectsRoot)) return null;
  const local = join(projectDir(process.cwd()), id + '.jsonl');
  if (existsSync(local)) return local;
  for (const d of readdirSync(projectsRoot)) { const p = join(projectsRoot, d, id + '.jsonl'); if (existsSync(p)) return p; }
  return null;
}
// The subagents of the session whose transcript is `file`: each writes a transcript of its own to
// <session>/subagents/agent-<id>.jsonl, with what Claude Code knows of it (name, type, task, model, effort, the Agent
// call that started it) in agent-<id>.meta.json.
// An agent can start agents of its own: they are in the same folder, and their meta names the parent (parentAgentId).
// Listed as a tree, each agent right after its parent, in the order they started; `depth` is 1 for an agent the session
// started. An agent whose parent isn't there is listed at the top, and one whose meta can't be read by its id.
// `metas`: the metas read before, by path, with their mtime and size: one that didn't change is not read again.
/**
 * @param {string} file
 * @param {Map<string, { stamp: string, meta: Record<string, any> }>} [metas]
 * @returns {Subagent[]}
 */
export function subagentsOf(file, metas = new Map()) {
  const dir = join(dirname(file), basename(file, '.jsonl'), 'subagents');
  /** @type {{ agent: Subagent, born: number }[]} */
  const out = [];
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    const m = name.match(/^agent-(.+)\.jsonl$/);
    if (!m) continue;
    const path = join(dir, name);
    /** @type {Record<string, any>} */
    let meta = {};
    try {
      const metaPath = join(dir, 'agent-' + m[1] + '.meta.json'), st = statSync(metaPath), stamp = st.mtimeMs + ':' + st.size;
      let read = metas.get(metaPath);
      if (read?.stamp !== stamp) metas.set(metaPath, read = { stamp, meta: JSON.parse(readFileSync(metaPath, 'utf8')) });
      meta = read.meta;
    } catch {}
    let born = 0;
    try { born = statSync(path).birthtimeMs; } catch { continue; }
    const agentName = meta.name ?? meta.agentType ?? m[1];
    // A skill run as an agent is described as "/<name>": that names it again rather than its task.
    const task = typeof meta.description === 'string' ? meta.description.trim() : '';
    out.push({ born, agent: { id: m[1], file: path, name: agentName, description: task === agentName || task === '/' + agentName ? '' : task,
      agentType: meta.agentType ?? '', model: meta.model ?? null, finished: !!meta.finished, effort: meta.effort ?? null, toolUseId: meta.toolUseId ?? null,
      parent: typeof meta.parentAgentId === 'string' ? meta.parentAgentId : null, depth: 1 } });
  }
  const started = out.sort((a, b) => a.born - b.born || a.agent.id.localeCompare(b.agent.id)).map((x) => x.agent);
  // Each agent under its parent, or at the top when it names none, itself, or one that isn't listed.
  const ids = new Set(started.map((a) => a.id));
  for (const a of started) if (!a.parent || !ids.has(a.parent) || a.parent === a.id) a.parent = null;
  /** @type {Map<string | null, Subagent[]>} */
  const children = new Map();
  for (const a of started) getOrInsert(children, a.parent, () => []).push(a);
  /** @type {Subagent[]} */
  const tree = [];
  const placed = new Set();
  /**
   * @param {Subagent} a
   * @param {number} depth
   */
  const add = (a, depth) => {
    if (placed.has(a)) return;
    placed.add(a); tree.push(Object.assign(a, { depth }));
    for (const c of children.get(a.id) ?? []) add(c, depth + 1);
  };
  for (const a of children.get(null) ?? []) add(a, 1);
  for (const a of started) { // parents in a cycle: none leads to the top, so the first that started goes there
    if (placed.has(a)) continue;
    a.parent = null; add(a, 1);
  }
  return tree;
}
/**
 * @param {Entry} o
 * @returns {Block[]}
 */
export const contentOf = (o) => (o.isSidechain || !Array.isArray(o.message?.content) ? [] : o.message.content);
/**
 * @param {Entry} o
 * @returns {boolean}
 */
export const isContextOutput = (o) => o.type === 'user' && typeof o.message?.content === 'string' && o.message.content.startsWith('## Context Usage');
// Names of the tools a ToolSearch result loaded (their full definitions join the context).
/**
 * @param {Block} b
 * @returns {string[]}
 */
export const loadedBy = (b) => (b.type === 'tool_result' && Array.isArray(b.content)
  ? b.content.filter((x) => x.type === 'tool_reference' && x.tool_name).map((x) => x.tool_name) : []);
// A slash command as a user entry records it: its name (without the slash) and arguments; null for other text.
/**
 * @param {string} text
 * @returns {{ name: string, args: string } | null}
 */
export function commandOf(text) {
  const name = text.match(/<command-name>\/?([^<]+)<\/command-name>/)?.[1].trim();
  return name ? { name, args: text.match(/<command-args>([^<]*)<\/command-args>/)?.[1].trim() ?? '' } : null;
}
// What the user typed, if `text` of user entry `o` is that: a slash command with its arguments, a !command, else the
// text itself; '' for text Claude Code sent in their name (a caveat, the output of a command or of !, a reminder). A
// meta entry or a compaction summary is Claude Code's whatever its text.
/**
 * @param {Entry} o
 * @param {string} text
 * @returns {string}
 */
export function typedText(o, text) {
  if (o.isMeta || o.isCompactSummary) return '';
  const command = commandOf(text);
  if (command) return ('/' + command.name + ' ' + command.args).trim();
  const bash = text.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bash) return '!' + bash[1].trim();
  return /^\s*<(local-command|system-reminder|command-message|bash-stdout|bash-stderr)/.test(text) ? '' : text;
}
// Attachments that are records for Claude Code itself rather than text sent to the model.
export const INTERNAL_ATTACHMENTS = new Set(['prompt_snapshot', 'deferred_tools_record']);
// Index just after the last compaction: everything earlier is no longer in context.
/**
 * @param {Entry[]} entries
 * @returns {number}
 */
export const contextStart = (entries) => entries.findLastIndex((o) => o.type === 'system' && o.subtype === 'compact_boundary') + 1;

// The skill a Skill tool call invoked, if any: those calls are split per skill.
/**
 * @param {Block} b
 * @returns {string | undefined}
 */
export const skillOf = (b) => (b.name === 'Skill' && b.input?.skill) || undefined;
