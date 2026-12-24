'use strict';
// Builds the import graph over the working tree as it is now.

const fs = require('fs');
const path = require('path');
const { extractImports } = require('./imports');

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
// Source files in languages extractImports cannot read. No such list is ever
// complete, so the report line says that too.
const UNREAD = new RegExp(`\\.(${[
  'vue svelte astro mdx py go rb java rs php cs swift kt kts',
  'c h cpp hpp cc m mm dart scala ex exs erl lua pl r sh sql groovy clj hs ml zig nim',
].join(' ').split(' ').join('|')})$`, 'i');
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

// How many such files, by extension, and one of them; null when there are none.
function countUnread(paths) {
  const byExt = new Map();
  let first = null;
  let n = 0;
  for (const f of paths) {
    if (f.includes('node_modules/')) continue;
    const m = UNREAD.exec(f);
    if (!m) continue;
    n++;
    const ext = `.${m[1].toLowerCase()}`;
    byExt.set(ext, (byExt.get(ext) || 0) + 1);
    if (first === null || f < first) first = f;
  }
  if (!n) return null;
  const kinds = [...byExt].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(([e, k]) => (byExt.size > 1 ? `${k} ${e}` : e)).join(', ');
  return { n, kinds, first };
}

// The line for "not checked".
function unreadLanguages(paths) {
  const u = countUnread(paths);
  return u && `${u.n} file${u.n === 1 ? '' : 's'} in a language doomdiff does not read (${u.kinds}), so their imports were not checked, e.g. ${u.first}. It knows a fixed list of languages; any outside that list are not detected`;
}

module.exports = { buildGraph, countUnread, unreadLanguages, SOURCE_EXT };
