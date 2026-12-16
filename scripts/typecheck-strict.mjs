#!/usr/bin/env node
// Temporary: lets `strict` land file by file. `strict` is one setting for the whole program, so this runs
// the check with --strict and fails only on errors in the files listed below. Delete it once tsconfig.json
// sets "strict": true.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Files (relative to the repository root) that must have no errors under --strict. */
const FINISHED = new Set([
  'scripts/context-treemap.mjs',
  'scripts/lib/content.mjs',
  'scripts/lib/context.mjs',
  'scripts/lib/history.mjs',
  'scripts/lib/instance.mjs',
  'scripts/lib/model.mjs',
  'scripts/lib/page.mjs',
  'scripts/lib/server.mjs',
  'scripts/lib/skills.mjs',
  'scripts/lib/transcript.mjs',
  'scripts/lib/util.mjs',
  'scripts/lib/version.mjs',
  'scripts/typecheck-strict.mjs',
]);

const root = path.resolve(import.meta.dirname, '..');
const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');
const run = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--strict', '--pretty', 'false'], {
  cwd: root,
  encoding: 'utf8',
});
if (run.error) throw run.error;

// An error starts a line as `file(line,col): error TSxxxx: …`; indented lines below it continue it.
/** @type {string[][]} */
const errors = [];
for (const line of run.stdout.split('\n')) {
  if (/^\S.*\(\d+,\d+\): error /.test(line)) errors.push([line]);
  else if (line.trim() && errors.length) errors[errors.length - 1].push(line);
}
const failing = errors.filter(([first]) => FINISHED.has(first.slice(0, first.indexOf('('))));
for (const lines of failing) console.error(lines.join('\n'));
const others = errors.length - failing.length;
console.log(`strict: ${failing.length} error(s) in ${FINISHED.size} finished file(s); ${others} elsewhere`);
process.exitCode = failing.length ? 1 : 0;
