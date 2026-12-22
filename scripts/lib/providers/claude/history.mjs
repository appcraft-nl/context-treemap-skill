import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { commandOf, contentOf, jsonlFiles, projectDir, projectsRoot, skillOf } from './transcript.mjs';
import { toolGroup } from '../../util.mjs';
/** @import { History } from '../../types.js' */

// Past sessions: which tools, skills and slash commands the transcripts used.
// `scope`: project, all or none; `days`: only transcripts from the last n days (0: all).
/**
 * @param {string} scope
 * @param {number} days
 * @param {string} [project] the selected project’s transcript directory
 * @returns {History | null}
 */
export function scanHistory(scope, days, project = projectDir(process.cwd())) {
  if (scope === 'none' || !existsSync(projectsRoot)) return null;
  const dirs = scope === 'all' ? readdirSync(projectsRoot).map((d) => join(projectsRoot, d)) : [project];
  const since = days ? Date.now() - days * 864e5 : 0;
  const sessions = new Set(), groups = new Set(), skillCalls = new Map(), commands = new Map();
  /**
   * @param {Map<string, number>} m
   * @param {string} k
   */
  const count = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const d of dirs) {
    if (!existsSync(d) || !statSync(d).isDirectory()) continue;
    for (const f of jsonlFiles(d)) {
      if (since && statSync(f).mtimeMs < since) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        const isCommand = line.includes('<command-name>');
        if (!isCommand && !line.includes('"tool_use"')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (since && o.timestamp && Date.parse(o.timestamp) < since) continue;
        if (isCommand && o.type === 'user') {
          const text = typeof o.message?.content === 'string' ? o.message.content : JSON.stringify(o.message?.content ?? '');
          const command = commandOf(text);
          if (command) count(commands, command.name);
        }
        if (o.type !== 'assistant') continue;
        for (const b of contentOf(o)) {
          if (b.type !== 'tool_use') continue;
          const skill = skillOf(b);
          groups.add(toolGroup(b.name, skill)[0]);
          if (skill) count(skillCalls, skill);
          sessions.add(o.sessionId);
        }
      }
    }
  }
  return { scope, days, sessions: sessions.size, groups, skillCalls, commands };
}
