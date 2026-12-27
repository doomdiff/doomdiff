'use strict';
// Orchestrates one run. Pure facts from git and the file system; no model calls.

const fs = require('fs');
const path = require('path');
const { git, inspect, changeset, readAtCommit } = require('./git');
const { Resolver } = require('./resolve');
const { buildGraph, unreadFiles } = require('./graph');
const { removedFiles, stillImported, filesWorthReading, unresolvedMentioningRemoved } = require('./checks/stillImported');
const { quietAdditions, BASE_FILES } = require('./checks/quietAdditions');
const { outsideScope } = require('./checks/outsideScope');
const { undoPlan, parseStatus } = require('./checks/undo');
const { commitGroups } = require('./checks/groups');

function timer() {
  const start = process.hrtime.bigint();
  let last = start;
  const marks = [];
  return {
    mark(label) {
      const now = process.hrtime.bigint();
      marks.push({ label, ms: Number(now - last) / 1e6 });
      last = now;
    },
    total: () => Number(process.hrtime.bigint() - start) / 1e6,
    marks,
  };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const where = (x) => `${x.file}:${x.line}`;

async function analyse({ cwd, since, task = null }) {
  const T = timer();
  // The import grep starts inside inspect(), in parallel with everything else,
  // and is cancelled if nothing was removed.
  const { repo, refs, files, scratch, grep } = await inspect(cwd, since);
  T.mark('git: refs, merge-base, file list, scratch index');
  const baseFiles = readAtCommit(repo.root, refs.base, BASE_FILES);
  baseFiles.catch(() => {});
  let cs;
  try {
    cs = await changeset(repo, refs.base, scratch);
  } catch (e) {
    grep.cancel();
    throw e;
  }
  const atBase = await baseFiles;
  const changes = cs.entries;
  T.mark('git: diff');

  const notChecked = [...cs.warnings];
  const removed = removedFiles(changes);

  // Files that exist in the working tree right now.
  const existing = new Set([...files.tracked, ...files.untracked]);
  for (const p of removed.keys()) existing.delete(p);

  // --- check 4: quiet additions ---
  const qa = quietAdditions({ root: repo.root, changes, atBase });
  notChecked.push(...qa.notChecked);
  T.mark('quiet additions');

  // One resolver (tsconfig aliases etc.) for both import checks, built on demand.
  let resolver = null;
  let pkg = null;
  const getResolver = () => {
    if (!resolver) {
      try { pkg = JSON.parse(fs.readFileSync(path.join(repo.root, 'package.json'), 'utf8')); } catch { /* none */ }
      resolver = new Resolver({ root: repo.root, files: existing, packageJson: pkg });
    }
    return resolver;
  };

  // --- check 3: still imported (only needed when something was removed) ---
  let still = [];
  let graphStats = null;
  if (!removed.size) {
    grep.cancel();
  } else {
    const grepLines = await grep.result;
    T.mark('git: grep import lines');
    const only = filesWorthReading(grepLines, removed);
    const graph = await buildGraph({ root: repo.root, files: existing, resolver: getResolver(), only });
    T.mark(`read + parse ${graph.scanned} of ${grepLines.size} files with imports`);
    still = stillImported(graph, removed);
    graphStats = { scanned: graph.scanned, withImports: grepLines.size };

    // Blind spots that apply because files were removed.
    if (graph.dynamic.length) {
      const eg = graph.dynamic.slice(0, 2).map(where).join(', ');
      notChecked.push(`${plural(graph.dynamic.length, 'dynamic import')} could not be resolved (computed import()/require()), e.g. ${eg}`);
    }
    const unresolved = unresolvedMentioningRemoved(graph, removed);
    if (unresolved.length) {
      notChecked.push(
        `${plural(unresolved.length, 'import')} named like a removed file but via an alias or package doomdiff could not resolve: ` +
          unresolved.slice(0, 3).map((u) => `'${u.spec}' in ${where(u)}`).join(', ') +
          (unresolved.length > 3 ? ', …' : '')
      );
    }
    if (graph.skippedLarge.length) notChecked.push(`${plural(graph.skippedLarge.length, 'file')} over 1 MB not scanned for imports`);
    T.mark('still imported');
  }

  // --- check 2: outside scope, and check 5: undo (only with --task) ---
  let scope = null;
  let undo = null;
  if (task) {
    scope = await outsideScope({
      root: repo.root, base: refs.base, task, changes, existing, removed, packageJson: (getResolver(), pkg), resolverNow: getResolver(),
    });
    notChecked.push(...scope.notChecked);
    if (scope.outside.length) {
      // Files an in-scope file imports never go into an undo command.
      const undoable = scope.outside.filter((c) => !scope.kept.has(c.path));
      // What is uncommitted decides what a stash has to save. Read-only: optional
      // locks are off, so status does not refresh the index.
      const st = await git(repo.root, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=no', '--ignore-submodules=all']);
      undo = undoPlan({
        base: refs.base, outside: undoable, tracked: new Set(files.tracked), status: parseStatus(st.out),
        onDisk: (p) => { try { fs.lstatSync(path.join(repo.root, p)); return true; } catch { return false; } },
      });
      undo.kept = [...scope.kept].map(([file, importers]) => ({ file, importers }));
      notChecked.push(...undo.notes);
    }
    T.mark('outside scope');
  }

  // --- commit groups: a reading aid when no task resolved to files. Shown only
  // when the report already has something to say, so a quiet run stays quiet.
  let groups = null;
  const scopeResolved = scope && !scope.skipped;
  const saying = still.length || qa.findings.length || notChecked.length || (scopeResolved && scope.outside.length);
  if (!scopeResolved && saying && changes.length) {
    const g = await commitGroups({ root: repo.root, base: refs.base, changes, existing, packageJson: (getResolver(), pkg), resolverNow: getResolver() });
    groups = g.result;
    notChecked.push(...g.notChecked);
    T.mark('commit groups');
  }

  if (resolver) {
    for (const f of resolver.nestedAliasConfigs) notChecked.push(`${f} defines path aliases, only root tsconfig/jsconfig files are read`);
    for (const f of resolver.configErrors) notChecked.push(`${f} could not be parsed, its path aliases are not applied`);
  }

  // Ignored .env files: git has no baseline for them.
  const tracked = new Set([...files.tracked, ...files.untracked]);
  let ignoredEnv = [];
  try {
    ignoredEnv = fs.readdirSync(repo.root).filter((n) => /^\.env(\..*)?$/.test(n) && !tracked.has(n) && fs.statSync(path.join(repo.root, n)).isFile());
  } catch { /* unreadable root: nothing to say */ }
  if (ignoredEnv.length) notChecked.push(`${ignoredEnv.join(', ')} ${ignoredEnv.length === 1 ? 'is' : 'are'} gitignored, no baseline to compare`);

  // Files doomdiff cannot parse matter only when something they import may be gone:
  // a file was deleted or renamed, or the printed undo would do that. Otherwise a
  // deploy script would end every quiet run. Added after the commit groups, which
  // only appear when there is more than this to say.
  const undoPrinted = undo && (undo.safe.length > 0 || undo.destructive);
  if (removed.size || undoPrinted) {
    const unread = unreadFiles(existing);
    if (unread) notChecked.push(unread);
  }

  // A sparse checkout marks files that are simply not on disk; those cannot have changed.
  const hidden = files.hidden.filter((f) => fs.existsSync(path.join(repo.root, f)));
  if (hidden.length) notChecked.push(`${plural(hidden.length, 'file')} marked assume-unchanged or skip-worktree, so git hides any change to ${hidden.length === 1 ? 'it' : 'them'}, e.g. ${hidden[0]}`);

  for (const c of changes) if (c.submodule) notChecked.push(`submodule ${c.path} ${c.status}, its contents are not inspected`);

  return {
    report: {
      base: { ref: refs.ref, refSha: refs.refSha, mergeBase: refs.base, head: refs.head },
      root: repo.root,
      changes,
      outsideScope: scope && !scope.skipped
        ? { seeds: [...scope.seeds].map(([file, token]) => ({ file, token })), inScope: scope.inScope, outside: scope.outside }
        : null,
      stillImported: still,
      groups,
      quietAdditions: qa.findings,
      undo,
      notChecked,
      stats: { files: existing.size, ...(graphStats || {}) },
    },
    timing: { marks: T.marks, totalMs: T.total() },
  };
}

function hasFindings(report) {
  return (
    (report.outsideScope && report.outsideScope.outside.length > 0) ||
    report.stillImported.length > 0 ||
    report.quietAdditions.length > 0
  );
}

module.exports = { analyse, hasFindings };
