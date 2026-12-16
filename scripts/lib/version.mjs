// The script's version: every file under its folder that runs (the entry, lib/, page/), so a change to any of them counts.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// The files under `dir` that run, sorted: no dotfiles (.DS_Store and the like) and no type-only files,
// so editing types.d.ts or a tsconfig does not restart a live server.
/**
 * @param {string} dir
 * @param {string[]} [out]
 * @returns {string[]}
 */
function sourceFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.endsWith('.d.ts') || e.name === 'tsconfig.json') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}
// Cheap: each file's path, size and mtime; null while a file is missing (mid-save or mid-pull).
/**
 * @param {string} dir
 * @returns {string | null}
 */
export function sourceStamp(dir) {
  try { return sourceFiles(dir).map((p) => { const s = statSync(p); return relative(dir, p) + ':' + s.size + ':' + s.mtimeMs; }).join('|'); } catch { return null; }
}
// The content hash of every file, with its path: what pages and servers compare.
/**
 * @param {string} dir
 * @returns {string}
 */
export function sourceHash(dir) {
  const h = createHash('sha1');
  for (const p of sourceFiles(dir)) h.update(relative(dir, p) + '\0').update(readFileSync(p)).update('\0');
  return h.digest('hex');
}
