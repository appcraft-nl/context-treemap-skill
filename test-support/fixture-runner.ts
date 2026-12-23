// Run the CLI against isolated synthetic fixtures, shared by the golden and browser tests.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Data } from '../scripts/lib/types.d.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const script = join(here, '..', 'scripts', 'context-treemap.ts');
export const fixtures = join(here, '..', 'test', 'fixtures');
// The fixture home with the user skills of test/fixtures/skills installed. They live outside a .claude/skills folder
// in the repo, or Claude Code would load them as real skills in every session here.
export const home = mkdtempSync(join(tmpdir(), 'ctx-treemap-home-'));
cpSync(join(fixtures, 'home'), home, { recursive: true });
cpSync(join(fixtures, 'skills'), join(home, '.claude', 'skills'), { recursive: true });
after(() => rmSync(home, { recursive: true, force: true }));

// `home`: the HOME to run in (default: the fixture home). `cwd`: the directory to run in (default: a scratch one).
// `claudeOutput`: a fixture the stub `claude` prints instead of failing, standing in for `claude -p /context`.
// `env`: extra environment variables. Paths under HOME read back as `<home>`, so snapshots don't depend on the checkout.
// Returns the page model the HTML embeds; `runFull` also returns the summary printed after the path.
// Runs are deterministic and callers only read the result, so each distinct run happens once.
interface RunOptions {
  sessionId?: string;
  claudeOutput?: string;
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
interface RunResult { data: Data; summary: string }
export const run = (...args: Parameters<typeof runFull>) => runFull(...args).data;
const runs = new Map<string, RunResult>();
export function runFull(args: string[], opts: RunOptions = {}): RunResult {
  const key = JSON.stringify([args, opts]);
  if (!runs.has(key)) runs.set(key, runOnce(args, opts));
  return runs.get(key)!;
}
function runOnce(args: string[], { sessionId, claudeOutput, home: homeDir = home, cwd, env: extraEnv }: RunOptions = {}): RunResult {
  const tmp = mkdtempSync(join(tmpdir(), 'ctx-treemap-test-'));
  try {
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'claude.cmd'), claudeOutput ? `@type "${claudeOutput}"\r\n` : '@echo stub claude must not run 1>&2\r\n@exit /b 97\r\n');
    } else {
      writeFileSync(join(bin, 'claude'), claudeOutput ? `#!/bin/sh\n/bin/cat '${claudeOutput}'\n` : '#!/bin/sh\necho "stub claude must not run" >&2\nexit 97\n');
      chmodSync(join(bin, 'claude'), 0o755);
    }
    const out = join(tmp, 'out.html');
    const env = {
      PATH: [bin, dirname(process.execPath)].join(delimiter),
      HOME: homeDir, USERPROFILE: homeDir, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      ...(sessionId && { CLAUDE_CODE_SESSION_ID: sessionId }),
      ...extraEnv,
    };
    const stdout = execFileSync(process.execPath, [script, ...args, '-o', out, '--no-open'], { cwd: cwd ?? tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const [path, ...rest] = stdout.split('\n');
    assert.equal(path, out);
    const m = readFileSync(out, 'utf8').match(/^let DATA = (.*);$/m);
    assert.ok(m, 'page has no DATA line');
    return { data: JSON.parse(m[1].replaceAll(JSON.stringify(homeDir).slice(1, -1), '<home>')), summary: rest.join('\n').trim() };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
