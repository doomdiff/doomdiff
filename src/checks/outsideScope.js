'use strict';
// Check 2: changed files outside the scope of --task.
//
// In scope = files the task names (seeds), files with a direct import edge to
// or from a seed (one hop, either direction), and the seeds' test files.
//
// Only edges that touch a changed file can change the answer, so instead of a
// repo-wide graph we read just the changed files and the seeds, twice: as they
// are now and as they were at the merge-base. Using both catches an import the
// session removed (it connected the files when the task was given) as well as
// one it added.

const fs = require('fs');
const path = require('path');
const { extractImports } = require('../imports');
const { Resolver } = require('../resolve');
const { readAtCommit } = require('../git');
const { resolveTask, stemOf } = require('./taskScope');

const P = path.posix;
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const MAX_BYTES = 1024 * 1024;

function testOf(file, seeds) {
  const base = P.basename(file);
  const m = /^(.*?)\.(test|spec)\.[cm]?[jt]sx?$/.exec(base);
  const inTestsDir = /(^|\/)__tests__\//.test(file);
  const stem = m ? m[1] : inTestsDir ? stemOf(file) : null;
  if (!stem) return null;
  for (const s of seeds.keys()) if (stemOf(s) === stem) return s;
  return null;
}

async function readNow(root, files) {
  const out = new Map();
  await Promise.all(files.map(async (f) => {
    try { out.set(f, await fs.promises.readFile(path.join(root, f), 'utf8')); } catch { /* gone */ }
  }));
  return out;
}

function edgesFrom(texts, resolver, dynamicSink, unresolvedSink = []) {
  const edges = []; // [from, to, line, spec]
  for (const [file, text] of texts) {
    if (text == null || !SOURCE_EXT.test(file) || text.length > MAX_BYTES) continue;
    const { imports, dynamic } = extractImports(text);
    for (const d of dynamic) dynamicSink.push({ file, line: d.line });
    for (const imp of imports) {
      const r = resolver.resolve(imp.spec, file);
      if (r.resolved) edges.push([file, r.resolved, imp.line, imp.spec]);
      else if (r.kind === 'alias' || r.kind === 'unknown') unresolvedSink.push({ file, line: imp.line, spec: imp.spec });
    }
  }
  return edges;
}

// The undo must never create the defect doomdiff reports. An out-of-scope file
// that an in-scope file imports (as the tree is now) stays out of the undo
// commands; so does anything a kept file imports, repeated until nothing
// changes. When an in-scope import cannot be resolved but ends in an
// out-of-scope file's name, that file is kept too: if we cannot tell, we do
// not touch it.
function keptOutOfUndo({ outside, inScopeFiles, nowEdges, unresolved }) {
  const kept = new Map(); // path -> [{file, line, spec, via: 'in scope'|'kept'|'unresolved'}]
  const anchor = (f) => (inScopeFiles.has(f) ? 'in scope' : kept.has(f) ? 'kept' : null);
  const stem = (p) => P.basename(p).replace(/\.[^.]+$/, '');
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of outside) {
      if (kept.has(c.path)) continue;
      const by = [];
      for (const [from, to, line, spec] of nowEdges) {
        if (to === c.path && from !== c.path && anchor(from)) by.push({ file: from, line, spec, via: anchor(from) });
      }
      for (const u of unresolved) {
        const last = u.spec.replace(/[?#].*$/, '').split('/').pop().replace(/\.[^.]+$/, '');
        if (last === stem(c.path) && anchor(u.file)) by.push({ file: u.file, line: u.line, spec: u.spec, via: 'unresolved' });
      }
      if (by.length) { kept.set(c.path, by); grew = true; }
    }
  }
  return kept;
}

/**
 * @returns {null | { seeds, ambiguous, notFound, outside, inScope, notChecked }}
 *          null when the task names no file (the caller reports that).
 */
async function outsideScope({ root, base, task, changes, existing, removed, packageJson, resolverNow }) {
  const pool = new Set([...existing, ...removed.keys()]);
  const { seeds, ambiguous, notFound } = resolveTask(task, pool);
  const notChecked = [];
  for (const a of ambiguous) notChecked.push(`'${a.token}' in --task matches ${a.count} files, not used for scope`);
  for (const n of notFound) notChecked.push(`'${n}' in --task matches no file`);
  if (!seeds.size) {
    notChecked.unshift(
      '--task named no file doomdiff could find, so scope was not checked\n' +
        'name a path to check scope, e.g. --task "redesign src/components/"'
    );
    return { seeds, outside: [], inScope: null, notChecked, skipped: true };
  }

  // A renamed seed is a seed under both names.
  for (const c of changes) {
    if (c.status !== 'renamed') continue;
    if (seeds.has(c.oldPath) && !seeds.has(c.path)) seeds.set(c.path, seeds.get(c.oldPath));
    if (seeds.has(c.path) && !seeds.has(c.oldPath)) seeds.set(c.oldPath, seeds.get(c.path));
  }

  // File set at the merge-base, derived from the change set.
  const baseSet = new Set(existing);
  for (const c of changes) {
    if (c.status === 'added' || c.status === 'renamed' || c.status === 'copied') baseSet.delete(c.path);
    if (c.status === 'renamed') baseSet.add(c.oldPath);
    if (c.status === 'deleted') baseSet.add(c.path);
  }

  const changedPaths = new Set();
  for (const c of changes) { changedPaths.add(c.path); if (c.oldPath) changedPaths.add(c.oldPath); }
  const interesting = [...new Set([...changedPaths, ...seeds.keys()])];

  const [nowTexts, baseTexts] = await Promise.all([
    readNow(root, interesting.filter((p) => existing.has(p))),
    readAtCommit(root, base, interesting.filter((p) => baseSet.has(p) && SOURCE_EXT.test(p))),
  ]);
  const dynamic = [];
  const unresolvedNow = [];
  const resolverBase = new Resolver({ root, files: baseSet, packageJson });
  const nowEdges = edgesFrom(nowTexts, resolverNow, dynamic, unresolvedNow);
  const edges = [...nowEdges, ...edgesFrom(baseTexts, resolverBase, [])];

  const linked = new Map(); // changed path -> seed it is linked to
  for (const [a, b] of edges) {
    if (seeds.has(a) && changedPaths.has(b) && !linked.has(b)) linked.set(b, a);
    if (seeds.has(b) && changedPaths.has(a) && !linked.has(a)) linked.set(a, b);
  }

  const outside = [];
  const inScope = { named: 0, byImport: 0, tests: 0 };
  const inScopeFiles = new Set([...seeds.keys()].filter((p) => existing.has(p)));
  for (const c of changes) {
    const names = c.oldPath ? [c.path, c.oldPath] : [c.path];
    let hit = true;
    if (names.some((n) => seeds.has(n))) inScope.named++;
    else if (names.some((n) => linked.has(n))) inScope.byImport++;
    else if (names.some((n) => testOf(n, seeds))) inScope.tests++;
    else { outside.push(c); hit = false; }
    if (hit && existing.has(c.path)) inScopeFiles.add(c.path);
  }
  const kept = keptOutOfUndo({ outside, inScopeFiles, nowEdges, unresolved: unresolvedNow });

  const seedDynamic = dynamic.filter((d) => seeds.has(d.file));
  if (seedDynamic.length) {
    notChecked.push(`${seedDynamic.length} computed import${seedDynamic.length === 1 ? '' : 's'} in task files could not be followed for scope, e.g. ${seedDynamic[0].file}:${seedDynamic[0].line}`);
  }
  return { seeds, outside, inScope, kept, notChecked, skipped: false };
}

module.exports = { outsideScope, testOf };
