// The script's version: every file under its folder that runs (the entry, lib/, page/), so a change to any of them counts.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { relative } from 'node:path';
import { walkFiles } from './util.mjs';

// The files under `dir` that run, sorted: no dotfiles (.DS_Store and the like) and no type-only files,
// so editing types.d.ts or a tsconfig does not restart a live server.
/** @param {string} dir */
const sourceFiles = (dir) => [...walkFiles(dir, (e) => !e.name.startsWith('.') && !e.name.endsWith('.d.ts') && e.name !== 'tsconfig.json')].sort();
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
