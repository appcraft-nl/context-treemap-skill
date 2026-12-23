import { join } from 'node:path';
import { run as runSnapshot, home } from './fixture-runner.ts';
import { sessionLister } from '../scripts/lib/providers/claude/sessions.ts';

// Browser tests use a snapshot of the treemap with the session metadata supplied by the live server.
export function run(args: string[], options: { sessionId: string }, others: import('../scripts/lib/types.d.ts').SessionOption[] = []) {
  const data = runSnapshot(args, options), id = options.sessionId;
  const session = sessionLister()(join(home, '.claude', 'projects', '-fixture-project', id + '.jsonl')).find(s => s.id === id)!;
  return { ...data, currentSession: id, session: id, sessions: [session, ...others] };
}

// An earlier session and its subagent, used by the page and transcript navigation tests.
export const earlier = { id: 's-old', time: '2026-01-10T09:30:00.000Z', prompt: 'Fix the login bug', size: 120000,
  agents: [{ id: 'b1', name: 'helper', description: 'Help out', finished: true, parent: null, depth: 1 }] };
