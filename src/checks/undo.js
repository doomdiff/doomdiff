'use strict';
// Check 5: commands that revert ONLY the out-of-scope files. Printed, never run.
//
// Split by what they can destroy:
//   safe         git restore --source=<merge-base> --staged --worktree -- <files that existed at the merge-base>
//                git rm --cached -- <new files git tracks>   (unstages; the file stays on disk)
//   destructive  git clean -f -- <files the session added>  (deletes them; no undo)
// Each command is kept as an argv array (for --json and for the tests that run
// them on a throwaway copy) plus a copyable string quoted for bash and PowerShell.

const NEEDS_LITERAL = /[*?[\]\\]|^:/;

function quote(p) {
  return /^[\w./@+=-]+$/.test(p) && !p.startsWith('@') ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

function undoPlan({ base, outside, tracked }) {
  const restore = [];
  const unstage = [];
  const clean = [];
  const skipped = [];
  const removeNew = (p) => {
    if (tracked.has(p)) unstage.push(p);
    clean.push(p);
  };
  for (const c of outside) {
    if (c.status === 'modified' || c.status === 'typechange' || c.status === 'deleted') restore.push(c.path);
    else if (c.status === 'renamed') { restore.push(c.oldPath); removeNew(c.path); }
    else if (c.status === 'added' || c.status === 'copied') removeNew(c.path);
    else skipped.push(c.path);
  }
  const all = [...restore, ...unstage, ...clean];
  const pre = all.some((p) => NEEDS_LITERAL.test(p)) ? ['--literal-pathspecs'] : [];
  const cmd = (args, paths) => {
    const argv = ['git', ...pre, ...args, '--', ...paths];
    return { argv, text: argv.map((a, i) => (i < argv.length - paths.length ? a : quote(a))).join(' ') };
  };
  const safe = [];
  if (restore.length) safe.push(cmd(['restore', `--source=${base.slice(0, 12)}`, '--staged', '--worktree'], restore));
  if (unstage.length) safe.push(cmd(['rm', '--cached', '-q'], unstage));
  const destructive = clean.length ? cmd(['clean', '-f'], clean) : null;
  const notes = [];
  if (skipped.length) notes.push(`undo does not cover ${skipped.length} unmerged file${skipped.length === 1 ? '' : 's'}: ${skipped.join(', ')}`);
  if (all.some((p) => p.includes("'"))) notes.push("a path in the undo commands contains a quote; it is quoted for bash, adjust it for PowerShell");
  return { safe, destructive, deletes: clean.length, notes };
}

module.exports = { undoPlan, quote };
