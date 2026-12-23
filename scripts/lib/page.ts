// The HTML page: page/'s files, with the page model and the helpers the page shares with the script (every export of
// shared.ts) written ahead of the page's scripts, as their source. helpers.js comes first, as the others use it as they
// load; client.js, which runs the page, comes last, once everything it uses as it starts exists.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as shared from './shared.ts';
import type { Data } from './types.d.ts';

// Read on first use. They are part of the script's version (version.ts), so a change to them starts a new server.
const pageDir = fileURLToPath(new URL('../page/', import.meta.url));
let pageFiles: Record<string, string> | undefined;
// The page's scripts, in the order they are inlined.
const SCRIPTS = ['helpers.js', 'highlight.js', 'json.js', 'agents.js', 'transcript.js', 'treemap.js', 'content.js', 'client.js'];
// `build`: the script version of a live page, which follows the server's /events stream and reloads when the server
// runs another version; null for a static page.
export function page(data: Data, build: string | null): string {
  const files = pageFiles ??= Object.fromEntries(['index.html', 'style.css', ...SCRIPTS].map((f) => [f, readFileSync(pageDir + f, 'utf8')]));
  const prelude = [
    `let DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};`,
    `const LIVE = ${build != null};`,
    `const BUILD = ${JSON.stringify(build)}; // the script version, to reload when the server runs another`,
    // The loaded functions have already been stripped of their TypeScript annotations by Node.
    ...Object.entries(shared).map(([name, f]) => `const ${name} = ${f};`),
  ].join('\n');
  return files['index.html']
    .replace('<link rel="stylesheet" href="style.css">', () => '<style>\n' + files['style.css'] + '</style>')
    .replace('<script src="client.js"></script>', () => '<script>\n' + prelude + '\n' + SCRIPTS.map((f) => files[f]).join('') + '</script>');
}
