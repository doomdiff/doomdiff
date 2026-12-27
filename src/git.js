'use strict';
// Every git call goes through here. Doomdiff never writes to the repository it
// inspects:
//  - GIT_OPTIONAL_LOCKS=0 stops git diff/status from refreshing .git/index.
//  - The change set is computed against a temporary copy of the index, and any
//    object git insists on writing (git add -N writes the empty blob) goes to a
//    temporary object directory, with the real one attached read-only as an
//    alternate.
//  - A ref can never be read as an option: refs starting with '-' are refused
//    (git forbids them anyway). rev-parse is not given --end-of-options, because it
//    prints that back as a line of its own output.
//  - The index is only ever copied with copyIndex, which keeps git's own protection
//    against missing a same-size edit.
//
// Process start is the dominant cost on Windows (~130ms per git call measured),
// so the calls run in two parallel stages rather than one after another.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UserError } = require('./errors');

const GLOBAL_ARGS = ['--no-pager', '-c', 'core.quotepath=false', '-c', 'core.safecrlf=false'];
const ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };

function finish(args, opts, status, stdout, stderr, error) {
  if (error) {
    if (error.code === 'ENOENT') throw new UserError('git is not installed or not on PATH');
    throw new UserError(`could not run git: ${error.message}`);
  }
  if (status !== 0 && !opts.allowFail) throw new UserError(`git ${args[0]} failed: ${stderr.trim()}`);
  return { ok: status === 0, buf: stdout, out: stdout.toString('utf8'), stderr };
}

function gitSync(cwd, args, opts = {}) {
  const res = spawnSync('git', [...GLOBAL_ARGS, ...args], {
    cwd, input: opts.input, maxBuffer: 1024 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, ...ENV, ...(opts.env || {}) },
  });
  return finish(args, opts, res.status, res.stdout || Buffer.alloc(0), res.stderr ? res.stderr.toString('utf8') : '', res.error);
}

function git(cwd, args, opts = {}) {
  let child;
  const promise = new Promise((resolve, reject) => {
    child = spawn('git', [...GLOBAL_ARGS, ...args], {
      cwd, windowsHide: true, env: { ...process.env, ...ENV, ...(opts.env || {}) },
    });
    const out = [];
    const err = [];
    let spawnError = null;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => { spawnError = e; });
    child.on('close', (status) => {
      try {
        resolve(finish(args, opts, status, Buffer.concat(out), Buffer.concat(err).toString('utf8'), spawnError));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.on('error', () => {}); // git may exit before reading all input
    child.stdin.end(opts.input === undefined ? undefined : opts.input);
  });
  promise.child = child;
  return promise;
}

// Stage 1: repo location, refs, merge-base and the file list, all in parallel.
//
// Stage 1 starts everything that does not need another git answer first: refs,
// merge-base, file list, the scratch index (needs only the .git location, found
// by walking up), and the import grep.
async function inspect(cwd, ref) {
  if (!ref || ref.startsWith('-')) throw new UserError(`'${ref}' is not a valid ref`);
  const guess = guessGitDir(cwd);
  const early = guess ? scratchIndex(cwd, guess) : null;
  const grep = grepImportLines(cwd);
  try {
    const [rp, mb, ls] = await Promise.all([
      git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', `${ref}^{commit}`, 'HEAD^{commit}'], { allowFail: true }),
      git(cwd, ['merge-base', ref, 'HEAD'], { allowFail: true }),
      git(cwd, ['ls-files', '-z', '-v', '--cached', '--others', '--exclude-standard', '--full-name', '--', ':(top)'], { allowFail: true }),
    ]);
    if (!rp.ok) diagnose(cwd, ref); // always throws
    const [root, gitDir, refSha, head, ...rest] = rp.out.trim().split(/\r?\n/);
    if (!mb.ok) throw new UserError(`'${ref}' and HEAD share no history.`);
    // Read by position, so make sure nothing has shifted.
    const isSha = (x) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(x || '');
    if (rest.length || !isSha(refSha) || !isSha(head) || !isSha(mb.out.trim())) throw new Error('git rev-parse gave an answer doomdiff does not understand');
    if (!ls.ok) throw new UserError(`git ls-files failed: ${ls.stderr.trim()}`);
    let scratch = early;
    if (!scratch || !samePath(scratch.gitDir, gitDir)) {
      if (scratch) await scratch.dispose();
      scratch = scratchIndex(root, gitDir);
    }
    return { repo: { root, gitDir }, refs: { ref, refSha, head, base: mb.out.trim() }, files: parseLsFiles(ls.out), scratch, grep };
  } catch (e) {
    grep.cancel();
    if (early) await early.dispose();
    throw e;
  }
}

const samePath = (a, b) => {
  const n = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

function guessGitDir(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  let d = path.resolve(cwd);
  for (;;) {
    const g = path.join(d, '.git');
    try {
      const st = fs.statSync(g);
      if (st.isDirectory()) return g;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(g, 'utf8'));
        if (m) return path.resolve(d, m[1]);
      }
    } catch { /* not here */ }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// Copy an index file and keep its modified time. git calls a file unchanged when its
// size and modified time match the index, and looks at the contents too only if the
// file is at least as new as the index file. A copy gets a new modified time on Linux
// (not on Windows), which makes every file look older than the index: a same-size edit
// made in the second the index was written then goes unseen. The time is read before
// copying and rounded down to a second, so any error makes git check more, not less.
function copyIndex(from, to) {
  const seconds = Math.floor(fs.statSync(from).mtimeMs / 1000);
  fs.copyFileSync(from, to);
  fs.utimesSync(to, seconds, seconds);
}

// A scratch copy of the index with every untracked (not ignored) file added as
// intent-to-add, so git diff sees new files and can pair them with deletions
// as renames. Objects git writes on the way go to a scratch directory.
//
// Staging runs WITHOUT the real object store linked as an alternate. When git
// writes an object it already has, it "freshens" it: it updates the mtime of
// the loose object or pack holding it, alternates included. `add -N` writes the
// empty blob, so on a repo with a packed empty file (.gitkeep) staging through
// alternates touched .git/objects/pack/*.pack. Without the link git cannot see
// the existing copy and writes its own into the scratch directory instead.
// Reading (the diff) uses `env`, which links the real objects; reads never
// freshen.
function scratchIndex(cwd, gitDir) {
  const tag = `doomdiff-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const tmpIndex = path.join(os.tmpdir(), `${tag}.index`);
  const tmpObjects = path.join(os.tmpdir(), `${tag}-objects`);
  const realObjects = path.join(gitDir, 'objects');
  const alt = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const env = {
    GIT_INDEX_FILE: tmpIndex,
    GIT_OBJECT_DIRECTORY: tmpObjects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alt ? `${realObjects}${path.delimiter}${alt}` : realObjects,
  };
  // Empty string, not undefined: undefined would let an inherited value through.
  const stageEnv = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: '' };
  const ready = (async () => {
    fs.mkdirSync(tmpObjects, { recursive: true });
    const realIndex = process.env.GIT_INDEX_FILE ? path.resolve(cwd, process.env.GIT_INDEX_FILE) : path.join(gitDir, 'index');
    if (fs.existsSync(realIndex)) copyIndex(realIndex, tmpIndex);
    else await git(cwd, ['read-tree', 'HEAD'], { env, allowFail: true }); // reads objects, writes only the scratch index
    await git(cwd, ['add', '--all', '--intent-to-add'], { env: stageEnv });
  })();
  ready.catch(() => {}); // awaited later; don't crash as "unhandled" meanwhile
  const cleanup = () => {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(`${tmpIndex}.lock`, { force: true });
    fs.rmSync(tmpObjects, { recursive: true, force: true });
  };
  return { gitDir, env, ready, cleanup, dispose: () => ready.catch(() => {}).then(cleanup) };
}

// Only runs on failure, so it can afford sequential calls.
function diagnose(cwd, ref) {
  if (!gitSync(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }).ok) {
    throw new UserError('not inside a git repository. doomdiff works on git repositories only.');
  }
  if (!gitSync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true }).ok) {
    throw new UserError('this repository has no commits yet, so there is nothing to compare against.');
  }
  throw new UserError(`unknown ref '${ref}'.${suggestRefs(cwd, ref)}`);
}

function suggestRefs(cwd, ref) {
  const r = gitSync(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], { allowFail: true });
  if (!r.ok) return '';
  const all = new Set(r.out.split(/\r?\n/).filter(Boolean));
  const likely = ['main', 'master', 'origin/main', 'origin/master', 'develop', 'trunk'].filter((x) => x !== ref && all.has(x));
  return likely.length ? ` Try --since ${likely[0]}${likely.length > 1 ? ` (also found: ${likely.slice(1).join(', ')})` : ''}.` : '';
}

function parseLsFiles(out) {
  const tracked = new Set();
  const untracked = [];
  const hidden = []; // git was told not to look: assume-unchanged (lower case) or skip-worktree (S)
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const p = entry.slice(2);
    if (p.endsWith('/')) continue; // nested repository
    if (entry[0] === '?') untracked.push(p);
    else {
      tracked.add(p);
      if (/[a-zS]/.test(entry[0])) hidden.push(p);
    }
  }
  return { tracked: [...tracked], untracked, hidden };
}

// Every line in a JS/TS file (tracked or untracked, not ignored) that looks
// like part of an import: it mentions import/require, or has `from '...'`.
// A cheap superset used to decide which files are worth reading in full.
// Returns { result: Promise<Map(file -> [line text])>, cancel() }.
function grepImportLines(cwd) {
  const p = git(cwd, [
    'grep', '-I', '-z', '-n', '--no-color', '--full-name', '--untracked', '-E',
    '-e', "(^|[^[:alnum:]_$.])(import|require)([^[:alnum:]_$]|$)|from[[:space:]]*['\"`]",
    '--', ...['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].map((e) => `:(top)*.${e}`),
  ], { allowFail: true });
  let cancelled = false;
  const result = p.then((r) => (cancelled ? new Map() : parseGrep(r.out)), (e) => { if (cancelled) return new Map(); throw e; });
  result.catch(() => {});
  return { result, cancel() { cancelled = true; p.child.kill(); } };
}

function parseGrep(out) {
  const byFile = new Map();
  for (const line of out.split('\n')) {
    const a = line.indexOf('\0');
    if (a < 0) continue;
    const b = line.indexOf('\0', a + 1);
    const file = line.slice(0, a);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(line.slice(b + 1));
  }
  return byFile;
}

// Stage 2: diff merge-base -> working tree through the scratch index.
async function changeset(repo, base, scratch) {
  try {
    await scratch.ready;
    const r = await git(repo.root, ['diff', '-z', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--raw', '--numstat', base], { env: scratch.env });
    const warnings = [];
    if (/rename detection was skipped/i.test(r.stderr)) {
      warnings.push('too many files changed for git rename detection, so some renames show as a delete plus an add');
    }
    return { entries: parseDiff(r.out), warnings };
  } finally {
    await scratch.dispose();
  }
}

const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged' };

// Parse `git diff -z --raw --numstat`. Raw records come first, then numstat
// records in the same order.
function parseDiff(out) {
  const t = out.split('\0');
  const entries = [];
  const stats = [];
  let i = 0;
  while (i < t.length) {
    const tok = t[i];
    if (tok === '') { i++; continue; }
    if (tok[0] === ':') {
      const [srcMode, dstMode, , , status] = tok.slice(1).split(' ');
      const code = status[0];
      const e = { status: STATUS[code] || code, srcMode, dstMode };
      if (code === 'R' || code === 'C') {
        e.similarity = Number(status.slice(1));
        e.oldPath = t[i + 1];
        e.path = t[i + 2];
        i += 3;
      } else {
        e.path = t[i + 1];
        i += 2;
      }
      if (srcMode === '160000' || dstMode === '160000') e.submodule = true;
      entries.push(e);
    } else {
      const parts = tok.split('\t');
      if (parts.length >= 3 && parts[2] === '') {
        stats.push({ added: parts[0], removed: parts[1], path: t[i + 2] });
        i += 3;
      } else {
        stats.push({ added: parts[0], removed: parts[1], path: parts.slice(2).join('\t') });
        i += 1;
      }
    }
  }
  const byPath = new Map(stats.map((s) => [s.path, s]));
  for (const e of entries) {
    const s = byPath.get(e.path);
    if (s && s.added !== '-') {
      e.added = Number(s.added);
      e.removed = Number(s.removed);
    } else if (s) {
      e.binary = true;
    }
  }
  return entries;
}

// Read several blobs at one commit (or tree) in one git call. Map(path -> string|null).
// opts.env lets a caller read from a snapshot's object store.
async function readAtCommit(root, commit, paths, opts = {}) {
  const result = new Map();
  if (!paths.length) return result;
  const r = await git(root, ['cat-file', '--batch'], { input: paths.map((p) => `${commit}:${p}`).join('\n') + '\n', env: opts.env });
  const buf = r.buf;
  let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.slice(pos, nl).toString('utf8');
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) { result.set(p, null); continue; }
    const size = Number(m[2]);
    result.set(p, m[1] === 'blob' ? buf.slice(pos, pos + size).toString('utf8') : null);
    pos += size + 1;
  }
  return result;
}

module.exports = { git, gitSync, copyIndex, inspect, changeset, parseDiff, readAtCommit, grepImportLines };
