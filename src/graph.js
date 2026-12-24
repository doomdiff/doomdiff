'use strict';
// Builds the import graph over the working tree as it is now.

const fs = require('fs');
const path = require('path');
const { extractImports } = require('./imports');

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const OTHER_IMPORTERS = /\.(vue|svelte|astro|mdx)$/;
const MAX_BYTES = 1024 * 1024;

// `only`: if given, read just these files (the rest are still counted for the
// .vue/.svelte "not scanned" note). Reading is the slow part on Windows (~1-2ms
// a file with on-access scanning), so reads run in parallel.
async function buildGraph({ root, files, resolver, only = null }) {
  const edges = new Map(); // file -> [{spec, line, via, kind, resolved, candidates}]
  const dynamic = []; // {file, line, via}
  const skippedLarge = [];
  const otherImporters = [];
  const toRead = [];
  for (const file of files) {
    if (file.includes('node_modules/')) continue;
    if (!SOURCE_EXT.test(file)) {
      if (OTHER_IMPORTERS.test(file)) otherImporters.push(file);
      continue;
    }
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
  return { edges, dynamic, skippedLarge, otherImporters, scanned };
}

module.exports = { buildGraph, SOURCE_EXT };
