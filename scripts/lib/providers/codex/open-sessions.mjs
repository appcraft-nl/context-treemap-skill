// Codex keeps an open writer-lock descriptor for the lifetime of a loaded thread.
// Inspect descriptors without acquiring a lock ourselves, which could interfere with a resume.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';

/** @param {string} home */
export function openSessionReader(home) {
  const dir = join(home, 'thread-writer-locks');
  let checked = -Infinity;
  /** @type {Set<string>} */
  let ids = new Set();
  return function openSessions() {
    if (Date.now() - checked < 5000) return ids;
    checked = Date.now();
    if (!existsSync(dir)) return ids = new Set();
    const result = spawnSync('lsof', ['-nP', '-Fn', '+d', dir], { encoding: 'utf8', timeout: 2000 });
    // lsof returns 1 for an empty result. Missing lsof or restricted process inspection degrades to history.
    if (result.error || result.status !== 0 && result.status !== 1) return ids = new Set();
    ids = new Set(result.stdout.split('\n').filter(line => line.startsWith('n') && !line.startsWith('n.'))
      .map(line => basename(line.slice(1))).filter(name => /^[\da-f-]{36}\.lock$/i.test(name)).map(name => basename(name, '.lock')));
    return ids;
  };
}
