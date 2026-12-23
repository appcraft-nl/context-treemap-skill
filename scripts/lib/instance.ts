// A session's live server, as the launcher and the server itself see it: the environment that marks and configures a
// server process, its state file and saved /context output, and starting one.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ready, ServerState } from './types.d.ts';

// `--serve` starts this script again as a detached server (marked by SERVER_ENV) and waits only until it is listening:
// the server does all the work once, sends back its URL and summary, and keeps running after this process returns.
// One server per session; its pid, URL and key (this script's version and the arguments) are kept in a state file, so
// running --serve again reuses it. A run with another key, or one that finds the page stale, replaces it and passes
// its port on (PORT_ENV) so that an open page's event stream reconnects. A server also replaces itself when its script
// changes (handOver); the version in the key still catches one that missed that, such as a server from before it.
// While it hands over, its state says so (handingOver), and a run waits for the new server rather than start another.
// The server keeps its `claude -p /context` output next to the state file (besideState), so the servers that replace
// it in the session skip that 10–60s run; an explicit --fresh, --stop and the idle timeout forget it.
// RECHECK_ENV: the wait in ms before each background `claude -p /context` (recheckContext), for the tests.
// IDLE_ENV: how long in ms the server runs on with no page open (10 minutes), and PAUSED_IDLE_ENV after a hidden
// page's last ping (2 hours), for the tests.
// OPEN_PAGES: the header of a server's /summary that gives its open pages (event streams, and hidden pages that
// pinged lately): a run that reuses the server, or replaces it on the same port (where its pages reconnect), opens no
// other tab.
// FOLLOW_ENV: the transcript the server that handed over was showing (after /clear, not this session's).
export const SERVER_ENV = 'CONTEXT_TREEMAP_SERVER', PORT_ENV = 'CONTEXT_TREEMAP_PORT', RECHECK_ENV = 'CONTEXT_TREEMAP_RECHECK_MS';
export const FOLLOW_ENV = 'CONTEXT_TREEMAP_FOLLOW', IDLE_ENV = 'CONTEXT_TREEMAP_IDLE_MS',
  PAUSED_IDLE_ENV = 'CONTEXT_TREEMAP_PAUSED_IDLE_MS', OPEN_PAGES = 'x-open-pages';
export const statePathOf = (id: string, provider: 'claude'|'codex' = 'claude'): string => join(tmpdir(), 'context-treemap-' + (provider === 'claude' ? '' : provider + '-') + encodeURIComponent(id) + '.json');
// A file next to the state file: `ext` '.context.json' (the server's `claude -p /context` output), '.log' or
// '.rechecked.json'.
export const besideState = (statePath: string, ext: string): string => statePath.replace(/\.json$/, ext);
// Publish a complete snapshot atomically. During handover both processes may write the same state path,
// so each uses its own temporary file in the same directory.
export function writeState(path: string, state: ServerState) {
  const temp = path + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(state));
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
// The server whose state file is at `path`, if it is still running, else null.
export function readState(path: string): ServerState | null {
  try { const s = JSON.parse(readFileSync(path, 'utf8')); process.kill(s.pid, 0); return s; } catch { return null; }
}
// Starts the script (`argv`: its path and arguments) as a detached server on `port` (0: any) with its output to `out`;
// resolves its ready message, or null if it did not start. The promise carries the process as `child`.
// out: a file descriptor, or inherit this process's
export function startServer(argv: string[], port: number | string, out: number | 'inherit', env: Record<string, string> = {}): Promise<Ready | null> & { child: import('node:child_process').ChildProcess } {
  const child = spawn(process.execPath, argv, {
    detached: true, windowsHide: true, stdio: ['ignore', out, out, 'ipc'], env: { ...process.env, [SERVER_ENV]: '1', [PORT_ENV]: String(port), ...env },
  });
  const ready = new Promise<Ready | null>((r) => { child.once('message', r); child.once('exit', () => r(null)); child.once('error', () => r(null)); })
    .then((ready) => { if (ready) { child.removeAllListeners(); child.disconnect(); child.unref(); } return ready; });
  return Object.assign(ready, { child });
}
