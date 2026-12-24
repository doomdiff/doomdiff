'use strict';
// Builds the import graph over the working tree as it is now.

const fs = require('fs');
const path = require('path');
const { extractImports } = require('./imports');

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
// Files that are not counted as unread: docs, data, markup, styles, images, fonts
// and archives. Everything else extractImports cannot parse is counted, so a new
// language needs no change here. (.mdx, .html and stylesheets can pull in other
// files; they are left out on purpose, and the report line says so.)
const NOT_CODE = new Set(('.md .mdx .txt .json .jsonc .yml .yaml .toml .lock .csv .tsv .xml .html .css .scss .sass .less ' +
  '.svg .png .jpg .jpeg .gif .webp .ico .woff .woff2 .ttf .otf .pdf .zip .gz').split(' '));
const MAX_BYTES = 1024 * 1024;

// `only`: if given, read just these files. Reading is the slow part on Windows (~1-2ms
// a file with on-access scanning), so reads run in parallel.
async function buildGraph({ root, files, resolver, only = null }) {
  const edges = new Map(); // file -> [{spec, line, via, kind, resolved, candidates}]
  const dynamic = []; // {file, line, via}
  const skippedLarge = [];
  const toRead = [];
  for (const file of files) {
    if (file.includes('node_modules/')) continue;
    if (!SOURCE_EXT.test(file)) continue;
    if (!only || only.has(file)) toRead.push(file);
  }
  toRead.sort();
  const texts = new Array(toRead.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(32, toRead.length) }, async () => {
    while (next < toRead.length) {
      const k = next++;
      try { texts[k] = await fs.promises.readFile(path.join(root, toRead[k]), 'utf8'); } catch { texts[k] = null; }
    }
  }));
  let scanned = 0;
  toRead.forEach((file, k) => {
    const text = texts[k];
    if (text == null) return;
    if (text.length > MAX_BYTES) { skippedLarge.push(file); return; }
    scanned++;
    const { imports, dynamic: dyn } = extractImports(text);
    for (const d of dyn) dynamic.push({ file, ...d });
    if (imports.length) edges.set(file, imports.map((imp) => ({ ...imp, ...resolver.resolve(imp.spec, file) })));
  });
  return { edges, dynamic, skippedLarge, scanned };
}

// Files whose imports cannot be read: how many, the three commonest extensions, and
// one of them. Null when there are none.
function countUnread(paths) {
  const byExt = new Map();
  let first = null;
  let n = 0;
  for (const f of paths) {
    if (f.includes('node_modules/') || SOURCE_EXT.test(f)) continue;
    // No extension: Makefile, and dotfiles such as .gitignore and .editorconfig.
    const ext = path.posix.extname(f).toLowerCase();
    if (ext.length < 2 || NOT_CODE.has(ext) || path.posix.basename(f) === '.env.example') continue;
    n++;
    byExt.set(ext, (byExt.get(ext) || 0) + 1);
    if (first === null || f < first) first = f;
  }
  if (!n) return null;
  const sorted = [...byExt].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  const more = sorted.length - 3;
  const kinds = sorted.slice(0, 3).map(([e, k]) => (sorted.length > 1 ? `${k} ${e}` : e)).join(', ') + (more > 0 ? ` and ${more} more kind${more === 1 ? '' : 's'}` : '');
  return { n, kinds, first };
}

// The line for "not checked".
function unreadFiles(paths) {
  const u = countUnread(paths);
  return u && `${u.n} file${u.n === 1 ? '' : 's'} doomdiff cannot parse (${u.kinds}), so their imports were not checked, e.g. ${u.first}. That is every file it cannot parse, except docs (.mdx too), data, HTML, styles, images, fonts, archives and files with no extension`;
}

module.exports = { buildGraph, countUnread, unreadFiles, SOURCE_EXT };
