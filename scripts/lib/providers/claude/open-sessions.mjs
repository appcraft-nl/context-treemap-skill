// Claude records a session ID and its owning process even while waiting for input.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function openSessions(dir = join(homedir(), '.claude', 'sessions')) {
  /** @type {Set<string>} */
  const ids = new Set();
  let files;
  try { files = readdirSync(dir); } catch { return ids; }
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (record.pid !== Number.parseInt(file) || record.pid <= 0 || typeof record.sessionId !== 'string' || !/^[\w-]+$/.test(record.sessionId)
        || record.kind !== 'interactive' || record.pidDomain && record.pidDomain !== process.platform) continue;
      try { process.kill(record.pid, 0); } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EPERM') continue;
      }
      ids.add(record.sessionId);
    } catch {} // registration may disappear or be rewritten during the scan
  }
  return ids;
}
