import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { estTok } from './util.mjs';
/** @import { Detail, SkillRef, TreeNode } from './types.js' */

// Skills on disk.
// A skill is a folder with a SKILL.md: in ~/.claude/skills, <cwd>/.claude/skills (or that of a subdirectory), or an
// installed plugin (its skills/ folder, or a SKILL.md at its root), where the skill's name is "<plugin>:<folder>".
const claudeDir = join(homedir(), '.claude');
/**
 * @param {string} name
 * @returns {string}
 */
export const bareSkill = (name) => name.slice(name.lastIndexOf(':') + 1);
// SKILL.md frontmatter as strings: enough YAML for `key: value`, quoted values, folded blocks and lists.
/**
 * @param {string} text
 * @returns {Record<string, string>}
 */
function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  /** @type {Record<string, string>} */
  const out = {};
  let key = null;
  for (const line of m ? m[1].split(/\r?\n/) : []) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) { key = kv[1]; out[key] = /^[>|][+-]?$/.test(kv[2]) ? '' : kv[2].replace(/^(["'])(.*)\1$/, '$2'); continue; }
    const item = line.trim();
    if (key && item && /^\s/.test(line)) out[key] += item.startsWith('- ') ? (out[key] ? ', ' : '') + item.slice(2) : (out[key] ? ' ' : '') + item;
  }
  return out;
}
// Plugins installed for this project, else for the user: [{ name, path }].
/** @returns {{ name: string, path: string }[]} */
function installedPlugins() {
  let plugins;
  try { plugins = JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins ?? {}; } catch { return []; }
  return Object.entries(plugins).flatMap(([key, entries]) => {
    const usable = (Array.isArray(entries) ? entries : []).filter((e) => e.installPath && existsSync(e.installPath));
    const e = usable.find((e) => e.projectPath === process.cwd()) ?? usable.find((e) => e.scope === 'user');
    return e ? [{ name: key.split('@')[0], path: e.installPath }] : [];
  });
}
/** @type {Map<string, SkillDir> | undefined} */
let skillDirs; // skill name -> { dir, source }, read on first use; the first place a name is found wins
/**
 * @typedef {{ dir: string, source: string }} SkillDir
 * @returns {Map<string, SkillDir>}
 */
function localSkillDirs() {
  if (skillDirs) return skillDirs;
  const dirs = skillDirs = new Map();
  /**
   * @param {string} name
   * @param {string} dir
   * @param {string} source
   */
  const add = (name, dir, source) => { if (!dirs.has(name) && existsSync(join(dir, 'SKILL.md'))) dirs.set(name, { dir, source }); };
  /**
   * @param {string} root
   * @param {string} source
   */
  const addAll = (root, source, prefix = '') => { try { for (const e of readdirSync(root)) add(prefix + e, join(root, e), source); } catch {} };
  addAll(join(claudeDir, 'skills'), 'User'); // a personal skill wins over a project skill of the same name
  addAll(join(process.cwd(), '.claude', 'skills'), 'Project');
  for (const p of installedPlugins()) {
    addAll(join(p.path, 'skills'), 'Plugin ' + p.name, p.name + ':');
    try { add(p.name + ':' + (frontmatter(readFileSync(join(p.path, 'SKILL.md'), 'utf8')).name || p.name), p.path, 'Plugin ' + p.name); } catch {}
  }
  return dirs;
}
// The folder of a skill by the name it goes by; a name without a plugin prefix matches a single plugin skill.
// `from`: the skills folder its listing line names, for a skill of a subdirectory ("… (from apps/web/.claude/skills — …)").
/**
 * @param {string} name
 * @param {string} [from]
 * @returns {SkillDir | null}
 */
function findSkillDir(name, from) {
  /**
   * @param {string} sub
   * @param {string} folder
   * @returns {SkillDir | null}
   */
  const inSubdir = (sub, folder) => {
    const dir = join(process.cwd(), sub, '.claude', 'skills', folder);
    return existsSync(join(dir, 'SKILL.md')) ? { dir, source: 'Project ' + sub } : null;
  };
  const sub = from?.match(/^(.+?)[\\/]\.claude[\\/]skills[\\/]?$/)?.[1];
  if (sub) return inSubdir(sub, bareSkill(name));
  const dirs = localSkillDirs();
  if (dirs.has(name)) return /** @type {SkillDir} */ (dirs.get(name));
  const scoped = name.match(/^(.*\/.*):([^:]+)$/); // a skill of a subdirectory, "apps/web:deploy"
  if (scoped) return inSubdir(scoped[1], scoped[2]);
  if (name.includes(':')) return null;
  const hits = [...dirs].filter(([n]) => bareSkill(n) === name);
  return hits.length === 1 ? hits[0][1] : null;
}
const FILE_WALK_LIMIT = 200, FILES_SHOWN = 30; // a plugin skill at its plugin's root walks the whole plugin
/**
 * @param {string} dir
 * @param {string} [base]
 * @param {{ path: string, size: number }[]} [out]
 */
function listFiles(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= FILE_WALK_LIMIT) break;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else if (e.isFile()) out.push({ path: relative(base, p).split('\\').join('/'), size: statSync(p).size });
  }
  return out;
}
// What a skill folder holds, read once: its frontmatter (description apart), the size of SKILL.md and its files.
/** @type {Map<string, Record<string, any>>} */
const skillInfos = new Map();
/**
 * @param {SkillDir} dir
 * @returns {Record<string, any>}
 */
function skillInfo({ dir, source }) {
  if (!skillInfos.has(dir)) {
    /** @type {Record<string, any>} */
    let info = { source, dir };
    try {
      const text = readFileSync(join(dir, 'SKILL.md'), 'utf8'), { name, description, ...rest } = frontmatter(text);
      const files = listFiles(dir);
      info = { ...info, description: description || undefined, frontmatter: rest, skillTokens: estTok(text),
        files: files.slice(0, FILES_SHOWN), fileCount: files.length >= FILE_WALK_LIMIT ? FILE_WALK_LIMIT + '+' : files.length };
    } catch {}
    skillInfos.set(dir, info);
  }
  return /** @type {Record<string, any>} */ (skillInfos.get(dir));
}
// Skill details: the listing line from the first request (already in `details`), the skills /context lists, and each
// one's folder where it is found. Returns name -> details id for any name a skill goes by: /context and past
// transcripts may drop a plugin prefix the listing has.
/**
 * @param {Map<string, Detail>} details
 * @param {TreeNode[]} skills /context's skill groups
 * @returns {SkillRef}
 */
export function addSkillDetails(details, skills) {
  /** @type {Map<string, string[]>} */
  const byBare = new Map(); // bare name -> the full names of skills with details
  /** @param {string} name */
  const index = (name) => { const b = bareSkill(name); (byBare.get(b) ?? /** @type {string[]} */ (byBare.set(b, []).get(b))).push(name); };
  for (const d of details.values()) if (d.kind === 'skill') index(d.name);
  /** @type {SkillRef} */
  const refFor = (name) => {
    if (!name) return undefined;
    if (details.has('skill:' + name)) return 'skill:' + name;
    const hits = (byBare.get(bareSkill(name)) ?? []).filter((other) => !other.includes(':') || !name.includes(':'));
    return hits.length === 1 ? 'skill:' + hits[0] : undefined;
  };
  for (const g of skills) for (const c of /** @type {TreeNode[]} */ (g.children)) {
    if (c.unlisted) continue;
    const full = /** @type {string} */ (c.full), ref = refFor(full);
    if (ref) details.set(ref, { source: g.name, .../** @type {Detail} */ (details.get(ref)) });
    else if (findSkillDir(full)) { details.set('skill:' + full, { kind: 'skill', name: full, source: g.name }); index(full); }
  }
  for (const [k, d] of details) {
    const dir = d.kind === 'skill' && findSkillDir(d.name, d.from);
    if (dir) details.set(k, { ...d, ...skillInfo(dir) });
  }
  return refFor;
}
