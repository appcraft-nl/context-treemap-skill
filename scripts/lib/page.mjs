// The HTML page: page/'s files, with the page model and the helpers the page shares with the script written ahead of
// client.js, as their source.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rowSize, rowTitle, rowTools } from './model.mjs';
import { estTok, serverLabel } from './util.mjs';
/** @import { Data } from './types.js' */

// Read on first use. They are part of the script's version (version.mjs), so a change to them starts a new server.
const pageDir = fileURLToPath(new URL('../page/', import.meta.url));
/** @type {Record<string, string> | undefined} */
let pageFiles;
// `build`: the script version of a live page, which follows the server's /events stream and reloads when the server
// runs another version; null for a static page.
/**
 * @param {Data} data
 * @param {string | null} build
 * @returns {string}
 */
export function page(data, build) {
  const files = pageFiles ??= Object.fromEntries(['index.html', 'style.css', 'client.js'].map((f) => [f, readFileSync(pageDir + f, 'utf8')]));
  const prelude = [
    `let DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};`,
    `const LIVE = ${build != null};`,
    `const BUILD = ${JSON.stringify(build)}; // the script version, to reload when the server runs another`,
    `const estTok = ${estTok}; // the script's own ≈ chars/4 estimate`,
    `const serverLabel = ${serverLabel};`,
    `const rowSize = ${rowSize}, rowTools = ${rowTools}, rowTitle = ${rowTitle};`,
  ].join('\n');
  return files['index.html']
    .replace('<link rel="stylesheet" href="style.css">', () => '<style>\n' + files['style.css'] + '</style>')
    .replace('<script src="client.js"></script>', () => '<script>\n' + prelude + '\n' + files['client.js'] + '</script>');
}
