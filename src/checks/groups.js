'use strict';
// Commit groups: a reading aid for a branch when no task resolves to files.
// Each changed file goes into the group of the commit it first appeared in on
// the branch. Groups are never scope: they are not in or out of anything and
// never produce undo commands. One fact is added: a group whose files share no
// import with any other group's files "connects to nothing else in the branch".

const fs = require('fs');
const path = require('path');
const { git, readAtCommit } = require('../git');
const { extractImports } = require('../imports');
const { Resolver } = require('../resolve');

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SHOW = 5; // largest groups shown; loners are always shown

async function branchCommits(root, base) {
  const [log, committed, merges] = await Promise.all([
    git(root, ['log', '--reverse', '--no-merges', '-z', '-M', '--name-only', '--format=%x01%H%x02%h%x02%at%x02%ct%x02%s', `${base}..HEAD`]),
    git(root, ['diff', '-z', '--name-only', '-M', base, 'HEAD']),
    git(root, ['rev-list', '--count', '--merges', `${base}..HEAD`]),
  ]);
  const commits = [];
  for (const chunk of log.out.split('\x01')) {
    if (!chunk) continue;
    const nl = chunk.indexOf('\n');
    const header = nl === -1 ? chunk : chunk.slice(0, nl);
    const [sha, short, authored, committedAt, subject] = header.replace(/\0+$/, '').split('\x02');
    const files = (nl === -1 ? '' : chunk.slice(nl + 1)).split('\0').map((f) => f.trim()).filter(Boolean);
    commits.push({ sha, short, subject, authored: Number(authored), committed: Number(committedAt), files });
  }
  return {
    commits,
    committedFiles: new Set(committed.out.split('\0').filter(Boolean)),
    merges: Number(merges.out.trim()) || 0,
  };
}

function edgesAmong(texts, resolver, members) {
  const edges = [];
  for (const [file, text] of texts) {
    if (text == null || !SOURCE_EXT.test(file)) continue;
    for (const imp of extractImports(text).imports) {
      const r = resolver.resolve(imp.spec, file);
      if (r.resolved && members.has(r.resolved) && r.resolved !== file) edges.push([file, r.resolved]);
    }
  }
  return edges;
}

async function commitGroups({ root, base, changes, existing, packageJson, resolverNow }) {
  const { commits, committedFiles, merges } = await branchCommits(root, base);
  const changed = changes.map((c) => c.path);
  const groupOf = new Map(); // file -> group key
  const groups = new Map(); // key -> {key, label, short, files: []}
  const add = (key, meta, file) => {
    if (!groups.has(key)) groups.set(key, { key, ...meta, files: [] });
    groups.get(key).files.push(file);
    groupOf.set(file, key);
  };
  const firstCommit = new Map();
  for (const c of commits) for (const f of c.files) if (!firstCommit.has(f)) firstCommit.set(f, c);
  for (const f of changed) {
    const c = firstCommit.get(f);
    if (c) add(c.sha, { subject: c.subject, short: c.short }, f);
    else if (committedFiles.has(f)) add('merges', { subject: null, label: 'changed only in merge commits' }, f);
    else add('uncommitted', { subject: null, label: 'not committed yet' }, f);
  }

  const notChecked = [];
  // Largest first; ties in commit order (oldest first), non-commit groups last.
  const order = new Map(commits.map((c, i) => [c.sha, i]));
  const pos = (g) => (order.has(g.key) ? order.get(g.key) : Infinity);
  const list = [...groups.values()].sort((a, b) => b.files.length - a.files.length || pos(a) - pos(b));
  const result = { commits: commits.length, merges, groups: list, single: null, collapsed: null };

  // One commit (squashed) or only uncommitted work: nothing to group. Say so, stop.
  if (list.length <= 1) {
    const only = list[0];
    if (only && only.subject !== null) {
      result.single = `all ${changed.length} changed files are in one commit, ${only.short} "${only.subject}", so there is nothing to group`;
      notChecked.push('the branch is a single commit (squashed?), so its files cannot be grouped by commit');
    } else if (only) {
      result.single = `all ${changed.length} changed files are ${only.key === 'uncommitted' ? 'uncommitted' : 'from merge commits'}, so there is nothing to group by commit`;
    }
    return { result, notChecked };
  }

  // Which groups connect to another group through a direct import, in either
  // direction, as the files are now or were at the merge-base.
  const members = new Set(changed);
  for (const c of changes) if (c.oldPath) members.add(c.oldPath);
  const baseSet = new Set(existing);
  for (const c of changes) {
    if (c.status === 'added' || c.status === 'renamed' || c.status === 'copied') baseSet.delete(c.path);
    if (c.status === 'renamed') baseSet.add(c.oldPath);
    if (c.status === 'deleted') baseSet.add(c.path);
  }
  const keyOf = (f) => groupOf.get(f) || groupOf.get((changes.find((c) => c.oldPath === f) || {}).path);
  const nowTexts = new Map();
  await Promise.all(changed.filter((f) => existing.has(f) && SOURCE_EXT.test(f)).map(async (f) => {
    try { nowTexts.set(f, await fs.promises.readFile(path.join(root, f), 'utf8')); } catch { /* gone */ }
  }));
  const baseTexts = await readAtCommit(root, base, [...members].filter((f) => baseSet.has(f) && SOURCE_EXT.test(f)));
  const resolverBase = new Resolver({ root, files: baseSet, packageJson });
  const edges = [...edgesAmong(nowTexts, resolverNow, members), ...edgesAmong(baseTexts, resolverBase, members)];
  const linked = new Set();
  for (const [a, b] of edges) {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (ka && kb && ka !== kb) { linked.add(ka); linked.add(kb); }
  }
  // Only a group with JS/TS in it can be said to connect to nothing: for a group
  // of CSS or markdown alone, the absence of imports says nothing.
  for (const g of list) g.connectsToNothing = !linked.has(g.key) && g.files.some((f) => SOURCE_EXT.test(f));

  const shown = list.filter((g, i) => i < SHOW || g.connectsToNothing);
  const hidden = list.filter((g) => !shown.includes(g));
  result.groups = shown;
  if (hidden.length) result.collapsed = { groups: hidden.length, files: hidden.reduce((n, g) => n + g.files.length, 0) };

  // What weakens this grouping, when it applies.
  notChecked.push('groups follow commit boundaries: a commit that mixes unrelated changes makes one mixed group');
  const rewritten = commits.filter((c) => c.committed - c.authored > 60).length;
  if (rewritten) {
    notChecked.push(`${rewritten} of ${commits.length} commits were committed later than written (rebased or amended?), so commit order may not be the order the work was done`);
  }
  if (merges) notChecked.push(`${merges} merge commit${merges === 1 ? '' : 's'} on the branch; files changed only in merges are grouped together`);
  return { result, notChecked };
}

module.exports = { commitGroups };
