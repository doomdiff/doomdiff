'use strict';
// Check 3: files deleted or renamed away that something in the repo still imports.
//
// An import is reported when it no longer resolves AND one of the paths it could
// have meant is a deleted / renamed-away file. So deleting foo.ts while
// foo/index.ts exists is not reported, and an importer the session already
// updated is not reported.

const path = require('path');

function removedFiles(changes) {
  const removed = new Map(); // path -> {status, renamedTo?}
  for (const c of changes) {
    if (c.status === 'deleted') removed.set(c.path, { status: 'deleted' });
    else if (c.status === 'renamed') removed.set(c.oldPath, { status: 'renamed', renamedTo: c.path });
  }
  return removed;
}

function stillImported(graph, removed) {
  const groups = new Map();
  for (const [file, imps] of graph.edges) {
    for (const imp of imps) {
      if (imp.resolved || !imp.candidates.length) continue;
      const hit = imp.candidates.find((c) => removed.has(c));
      if (!hit) continue;
      if (!groups.has(hit)) groups.set(hit, { path: hit, ...removed.get(hit), importers: [] });
      groups.get(hit).importers.push({ file, line: imp.line, spec: imp.spec });
    }
  }
  const out = [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const g of out) g.importers.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return out;
}

// Names a removed file can be imported by: 'src/util/index.ts' -> util, index;
// 'a/foo.service.ts' -> foo.service; 'types.d.ts' -> types.d, types.
function removedNames(removed) {
  const names = new Set();
  let index = false;
  for (const p of removed.keys()) {
    const base = path.posix.basename(p);
    const noExt = base.replace(/\.[^.]+$/, '');
    names.add(base);
    names.add(noExt);
    names.add(noExt.replace(/\.d$/, ''));
    if (noExt === 'index') {
      index = true;
      const dir = path.posix.basename(path.posix.dirname(p));
      if (dir && dir !== '.') names.add(dir);
    }
  }
  return { names, index };
}

// Does this specifier's last segment match a removed file's name? Also true
// for '.', '..', './' when an index file was removed.
function specMentions(spec, rn) {
  const s = spec.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const last = s.split('/').pop();
  if (last === '' || last === '.' || last === '..') return rn.index;
  const one = last.replace(/\.[^.]+$/, '');
  return rn.names.has(last) || rn.names.has(one) || rn.names.has(one.replace(/\.[^.]+$/, ''));
}

const QUOTED = /(['"`])([^'"`\n]*)\1/g;
const CALL_NOT_LITERAL = /(^|[^\w$.])(import|require)\s*\((?!\s*(['"])[^'"\n]*\3\s*[,)])/;

// From grep's import-like lines, pick the files worth reading in full: any
// quoted string on such a line naming a removed file, or a computed
// import()/require() (counted repo-wide for the "not checked" note). A superset:
// those files are then parsed properly, comments and all.
function filesWorthReading(grepLines, removed) {
  const rn = removedNames(removed);
  const only = new Set();
  for (const [file, lines] of grepLines) {
    for (const line of lines) {
      if (CALL_NOT_LITERAL.test(line)) { only.add(file); break; }
      let m;
      let hit = false;
      QUOTED.lastIndex = 0;
      while ((m = QUOTED.exec(line))) if (specMentions(m[2], rn)) { hit = true; break; }
      if (hit) { only.add(file); break; }
    }
  }
  return only;
}

// Imports that end in a removed file's name but that the resolver could not
// place (alias not in tsconfig, undeclared package). They may well be the
// removed file; we cannot tell.
function unresolvedMentioningRemoved(graph, removed) {
  const rn = removedNames(removed);
  const list = [];
  for (const [file, imps] of graph.edges) {
    for (const imp of imps) {
      if (imp.resolved || (imp.kind !== 'alias' && imp.kind !== 'unknown')) continue;
      if (imp.candidates.some((c) => removed.has(c))) continue; // already reported as still imported
      if (specMentions(imp.spec, rn)) list.push({ file, line: imp.line, spec: imp.spec });
    }
  }
  return list.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

module.exports = { removedFiles, stillImported, filesWorthReading, unresolvedMentioningRemoved };
