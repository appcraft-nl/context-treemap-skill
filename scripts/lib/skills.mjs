// Reading the contents of a skill directory resolved by a provider.
import { readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { estTok } from './shared.mjs';
import { getOrInsert, walkFiles } from './util.mjs';
/** @import { SkillInfo } from './types.js' */

// SKILL.md frontmatter as strings: enough YAML for `key: value`, quoted values, folded blocks and lists.
/**
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function frontmatter(text) {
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
const FILE_WALK_LIMIT = 200, FILES_SHOWN = 30; // a plugin skill at its plugin's root walks the whole plugin
/** @param {string} dir */
function listFiles(dir) {
  const out = [];
  for (const p of walkFiles(dir, (e) => !e.name.startsWith('.') && e.name !== 'node_modules')) {
    if (out.length >= FILE_WALK_LIMIT) break;
    out.push({ path: relative(dir, p).split('\\').join('/'), size: statSync(p).size });
  }
  return out;
}
// What a skill folder holds, read once: its frontmatter (description apart), the size of SKILL.md and its files.
/** @type {Map<string, SkillInfo>} */
const skillInfos = new Map();
/**
 * @param {{ dir: string, source: string }} dir
 * @returns {SkillInfo}
 */
export const skillInfo = ({ dir, source }) => getOrInsert(skillInfos, dir, () => {
  try {
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8'), { name, description, ...rest } = frontmatter(text);
    const files = listFiles(dir);
    return { source, dir, description: description || undefined, frontmatter: rest, skillTokens: estTok(text),
      files: files.slice(0, FILES_SHOWN), fileCount: files.length >= FILE_WALK_LIMIT ? FILE_WALK_LIMIT + '+' : files.length };
  } catch { return { source, dir }; }
});
