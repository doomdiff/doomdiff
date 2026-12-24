'use strict';
// Check 5: commands that revert ONLY the out-of-scope files. Printed, never run.
//
// In the order they are printed:
//   undo            git stash push -m "doomdiff undo <time>" -- <files on disk that git tracks>
//                   git restore --source=<merge-base> --staged --worktree -- <files that existed at the merge-base>
//                   git rm --cached -- <new files git tracks>   (unstages; the file stays on disk)
//   undo new files  git stash push -u -m "doomdiff undo new files <time>" -- <new files not committed>
//                   git clean -f -- <files the session added>
//
// The stashes are what make it reversible: restore overwrites uncommitted edits
// and clean deletes files, and git keeps no copy of either. If a stash could not
// save a file, that file is left out and the report says why, because someone who
// pastes the whole block would run the next command anyway.
//
// Getting contents back uses `git restore --source='stash@{0}'`, not `git stash
// pop`: pop merges, and leaves conflict markers in a file that also has commits
// on the branch, because the restore has changed it in the meantime.
//
// A new file that is committed on the branch must not go in the second stash:
// stashing puts the committed version straight back. Its edits go in the first.
//
// Each command is kept as an argv array (for --json and for the tests that run
// them on a throwaway copy) plus a copyable string quoted for bash and PowerShell.

const NEEDS_LITERAL = /[*?[\]\\]|^:/;

function quote(p) {
  return /^[\w./@+=-]+$/.test(p) && !p.startsWith('@') ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

// `git status --porcelain=v2 -z --no-renames --untracked-files=no`, as
// Map path -> { index, worktree, unmerged }. Only files with uncommitted changes.
function parseStatus(out) {
  const files = new Map();
  for (const rec of out.split('\0')) {
    const m = /^(?:1 (.)(.)(?: \S+){6}|u (.)(.)(?: \S+){8}) ([\s\S]+)$/.exec(rec);
    if (m) files.set(m[5], { index: m[1] || m[3], worktree: m[2] || m[4], unmerged: rec[0] === 'u' });
  }
  return files;
}

const stamp = (d) => {
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const files = (n) => `${n} file${n === 1 ? '' : 's'}`;

/**
 * @param base merge-base sha   @param outside changes to revert
 * @param tracked Set of paths in the index   @param status from parseStatus
 * @param onDisk (path) => boolean
 */
function undoPlan({ base, outside, tracked, status = new Map(), onDisk = () => true, now = new Date() }) {
  const notes = [];
  const held = new Map(); // reason -> paths left out
  const hold = (why, p) => { if (!held.has(why)) held.set(why, []); held.get(why).push(p); };
  const isIntent = (s) => s.index === '.' && s.worktree === 'A'; // git add -N
  // git refuses to stash anything at all while one of these exists.
  const blockers = (except) => [...status].filter(([p, s]) => s.unmerged || (isIntent(s) && !except.has(p))).map(([p]) => p);

  const restore = [];
  const added = [];
  const skipped = [];
  const submodules = new Set();
  for (const c of outside) {
    if (c.submodule) submodules.add(c.path);
    if (c.status === 'modified' || c.status === 'typechange' || c.status === 'deleted') restore.push(c.path);
    else if (c.status === 'renamed') { restore.push(c.oldPath); added.push(c.path); }
    else if (c.status === 'added' || c.status === 'copied') added.push(c.path);
    else skipped.push(c.path);
  }
  // Tracked, and in HEAD: the session committed it.
  const committed = (p) => tracked.has(p) && !(status.has(p) && (status.get(p).index === 'A' || isIntent(status.get(p))));
  const dirty = (p) => status.has(p) && !submodules.has(p) && onDisk(p);

  const blocked = blockers(new Set());
  const safeToChange = (p) => {
    if (submodules.has(p) || !onDisk(p)) return true; // no contents to lose
    if (!tracked.has(p)) { hold('on disk but not in git\'s index, so git stash would not save it', p); return false; }
    if (blocked.length && dirty(p)) { hold(`uncommitted edits, and git stash cannot run while ${blocked[0]} is ${status.get(blocked[0]).unmerged ? 'unmerged' : 'added with git add -N'}`, p); return false; }
    return true;
  };
  const toRestore = restore.filter(safeToChange);
  const toRemove = added.filter((p) => {
    if (committed(p)) return safeToChange(p);
    const s = status.get(p);
    if (s && s.index === 'A' && s.worktree === 'M') { hold('staged and then edited again, so git rm --cached would refuse it', p); return false; }
    return true;
  });

  const unstage = toRemove.filter((p) => tracked.has(p));
  const fresh = toRemove.filter((p) => !committed(p)); // exists nowhere but on disk
  const save = blocked.length ? [] : [...toRestore, ...toRemove.filter(committed)].filter((p) => onDisk(p) && !submodules.has(p));
  const all = [...toRestore, ...toRemove];

  const pre = all.some((p) => NEEDS_LITERAL.test(p)) ? ['--literal-pathspecs'] : [];
  const cmd = (args, paths) => {
    const argv = ['git', ...pre, ...args, '--', ...paths];
    const arg = (a) => (/[\s@^]/.test(a) ? (/[@^]/.test(a) ? a.replace(/^(--source=)(.*)$/, "$1'$2'") : `"${a}"`) : a);
    return { argv, text: argv.map((a, i) => (i < argv.length - paths.length ? arg(a) : quote(a))).join(' ') };
  };
  const time = stamp(now);

  // The new-files stash runs second, and pushes the first one down to number 1.
  // Printing 0 would be the worse mistake: it would quietly restore wrong contents.
  const canSaveNew = fresh.length > 0 && !blockers(new Set(unstage)).length;
  const nth = canSaveNew ? 1 : 0;

  const safe = [];
  let recover = null;
  if (save.length) {
    safe.push(cmd(['stash', 'push', '-m', `doomdiff undo ${time}`], save));
    recover = save.some(dirty)
      ? { ...cmd(['restore', `--source=stash@{${nth}}`], save), from: 'stash', number: nth }
      : { ...cmd(['restore', '--source=HEAD'], save), from: 'HEAD' };
  }
  if (toRestore.length) safe.push(cmd(['restore', `--source=${base.slice(0, 12)}`, '--staged', '--worktree'], toRestore));
  if (unstage.length) safe.push(cmd(['rm', '--cached', '-q'], unstage));

  const destructive = toRemove.length ? cmd(['clean', '-f'], toRemove) : null;
  let saveNew = null;
  let recoverNew = null;
  if (canSaveNew) {
    saveNew = cmd(['stash', 'push', '-u', '-m', `doomdiff undo new files ${time}`], fresh);
    recoverNew = cmd(['restore', '--source=stash@{0}^3'], fresh); // the third parent holds untracked files
  }

  for (const [why, paths] of held) notes.push(`undo leaves out ${files(paths.length)} it could lose (${why}): ${paths.join(', ')}`);
  if (skipped.length) notes.push(`undo does not cover ${skipped.length} unmerged file${skipped.length === 1 ? '' : 's'}: ${skipped.join(', ')}`);
  if (all.some((p) => p.includes("'"))) notes.push("a path in the undo commands contains a quote; it is quoted for bash, adjust it for PowerShell");
  if (all.length) notes.push('the undo keeps imports working but does not check types: run the type checker and the tests after it');
  return {
    safe, recover, destructive, saveNew, recoverNew,
    deletes: toRemove.length,
    unsaved: saveNew ? 0 : fresh.length, // what git clean would delete with no copy anywhere
    heldBack: [...held.values()].flat(), notes,
  };
}

module.exports = { undoPlan, parseStatus, quote };
