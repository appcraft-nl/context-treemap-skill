import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getOrInsert } from '../../util.ts';
import { frontmatter, skillInfo } from '../../skills.ts';
import type { Detail, Group, LeafNode } from '../../types.d.ts';
import type { SkillRef } from './types.d.ts';

// Skills on disk.
// A skill is a folder with a SKILL.md: in ~/.claude/skills, <cwd>/.claude/skills (or that of a subdirectory), or an
// installed plugin (its skills/ folder, or a SKILL.md at its root), where the skill's name is "<plugin>:<folder>".
const claudeDir = join(homedir(), '.claude');
export const bareSkill = (name: string): string => name.slice(name.lastIndexOf(':') + 1);
// Plugins installed for this project, else for the user: [{ name, path }].
function installedPlugins(cwd: string | null): { name: string, path: string }[] {
  let plugins;
  try { plugins = JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins ?? {}; } catch { return []; }
  return Object.entries(plugins).flatMap(([key, entries]) => {
    const usable = (Array.isArray(entries) ? entries : []).filter((e) => e.installPath && existsSync(e.installPath));
    const e = (cwd && usable.find((e) => e.projectPath === cwd)) || usable.find((e) => e.scope === 'user');
    return e ? [{ name: key.split('@')[0], path: e.installPath }] : [];
  });
}
const skillDirs: Map<string | null, Map<string, SkillDir>> = new Map(); // per project, read on first use; the first place a name is found wins
export type SkillDir = { dir: string, source: string };
function localSkillDirs(cwd: string | null): Map<string, SkillDir> {
  const cached = skillDirs.get(cwd);
  if (cached) return cached;
  const dirs = new Map();
  skillDirs.set(cwd, dirs);
  const add = (name: string, dir: string, source: string) => { if (!dirs.has(name) && existsSync(join(dir, 'SKILL.md'))) dirs.set(name, { dir, source }); };
  const addAll = (root: string, source: string, prefix = '') => { try { for (const e of readdirSync(root)) add(prefix + e, join(root, e), source); } catch {} };
  addAll(join(claudeDir, 'skills'), 'User'); // a personal skill wins over a project skill of the same name
  if (cwd) addAll(join(cwd, '.claude', 'skills'), 'Project');
  for (const p of installedPlugins(cwd)) {
    addAll(join(p.path, 'skills'), 'Plugin ' + p.name, p.name + ':');
    try { add(p.name + ':' + (frontmatter(readFileSync(join(p.path, 'SKILL.md'), 'utf8')).name || p.name), p.path, 'Plugin ' + p.name); } catch {}
  }
  return dirs;
}
// The folder of a skill by the name it goes by; a name without a plugin prefix matches a single plugin skill.
// `from`: the skills folder its listing line names, for a skill of a subdirectory ("… (from apps/web/.claude/skills — …)").
function findSkillDir(name: string, cwd: string | null, from?: string): SkillDir | null {
  const inSubdir = (sub: string, folder: string): SkillDir | null => {
    if (!cwd) return null;
    const dir = join(cwd, sub, '.claude', 'skills', folder);
    return existsSync(join(dir, 'SKILL.md')) ? { dir, source: 'Project ' + sub } : null;
  };
  const sub = from?.match(/^(.+?)[\\/]\.claude[\\/]skills[\\/]?$/)?.[1];
  if (sub) return inSubdir(sub, bareSkill(name));
  const dirs = localSkillDirs(cwd);
  if (dirs.has(name)) return (dirs.get(name) as SkillDir);
  const scoped = name.match(/^(.*\/.*):([^:]+)$/); // a skill of a subdirectory, "apps/web:deploy"
  if (scoped) return inSubdir(scoped[1], scoped[2]);
  if (name.includes(':')) return null;
  const hits = [...dirs].filter(([n]) => bareSkill(n) === name);
  return hits.length === 1 ? hits[0][1] : null;
}
// Skill details: the listing line from the first request (already in `details`), the skills /context lists, and each
// one's folder where it is found. Returns name -> details id for any name a skill goes by: /context and past
// transcripts may drop a plugin prefix the listing has.
// skills: /context's skill groups
export function addSkillDetails(details: Map<string, Detail>, skills: Group<LeafNode>[], cwd: string | null): SkillRef {
  const byBare: Map<string, string[]> = new Map(); // bare name -> the full names of skills with details
  const index = (name: string) => { const b = bareSkill(name); getOrInsert(byBare, b, () => []).push(name); };
  for (const d of details.values()) if (d.kind === 'skill') index(d.name);
  const refFor: SkillRef = (name) => {
    if (!name) return undefined;
    if (details.has('skill:' + name)) return 'skill:' + name;
    const hits = (byBare.get(bareSkill(name)) ?? []).filter((other) => !other.includes(':') || !name.includes(':'));
    return hits.length === 1 ? 'skill:' + hits[0] : undefined;
  };
  for (const g of skills) for (const c of g.children) {
    if (c.unlisted) continue;
    const full = (c.full as string), ref = refFor(full), d = ref ? details.get(ref) : undefined;
    if (ref && d?.kind === 'skill') details.set(ref, { source: g.name, ...d });
    else if (findSkillDir(full, cwd)) { details.set('skill:' + full, { kind: 'skill', name: full, source: g.name }); index(full); }
  }
  for (const [k, d] of details) {
    const dir = d.kind === 'skill' && findSkillDir(d.name, cwd, d.from);
    if (dir) details.set(k, { ...d, ...skillInfo(dir) });
  }
  return refFor;
}
