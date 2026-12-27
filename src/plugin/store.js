'use strict';
// Snapshots of a working tree, kept outside the repository, for the Claude Code
// plugin. Nothing here writes to the inspected repository:
//
// - staging uses a scratch index (GIT_INDEX_FILE) and a scratch object store
//   (GIT_OBJECT_DIRECTORY) under the plugin's data folder;
// - staging runs with NO alternates. If the real object store were linked,
//   writing an object git already has would "freshen" it (update the mtime of
//   the loose object or pack holding it). Without the link git writes its own
//   copy into the scratch store instead. write-tree --missing-ok accepts index
//   entries whose objects only the real repo holds;
// - reading (diff-tree, cat-file) links the real objects as alternates. Reads
//   never freshen.
//
// Layout under the data folder:
//   sessions/<session id>/events.jsonl            one JSON line per hook event
//   sessions/<session id>/repos/<key>/repo.json   which repo this store is for
//   sessions/<session id>/repos/<key>/index       scratch index
//   sessions/<session id>/repos/<key>/objects/    new blobs and trees only

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { git, copyIndex } = require('../git');

const STAGE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const PROMPT_CHARS = 500;
const KEEP_DAYS = 14;

const safeName = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
const sessionDir = (data, sessionId) => path.join(data, 'sessions', safeName(sessionId));
const norm = (p) => {
  const r = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const repoKey = (root) => crypto.createHash('sha1').update(norm(root)).digest('hex').slice(0, 12);
const inside = (p, root) => { const a = norm(p); const b = norm(root); return a === b || a.startsWith(b + path.sep); };

// Where the repository is. One git call; throws if cwd is not in a work tree.
async function locateRepo(cwd) {
  const r = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir']);
  const [root, common, gitDir] = r.out.trim().split(/\r?\n/);
  return { root: path.resolve(root), objects: path.join(common, 'objects'), index: path.join(gitDir, 'index'), key: repoKey(root) };
}

async function head(root) {
  const r = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true });
  return r.out.trim() || null;
}

// Stage the whole working tree (tracked and untracked, not ignored) into the
// scratch index at `store`, and return the tree id. `seedIndex` is the index to
// start from the first time (its stat cache saves re-hashing unchanged files).
async function snapshot(repo, store, seedIndex = repo.index) {
  const index = path.join(store, 'index');
  const objects = path.join(store, 'objects');
  fs.mkdirSync(objects, { recursive: true });
  if (!fs.existsSync(index) && fs.existsSync(seedIndex)) copyIndex(seedIndex, index);
  const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: '' };
  for (let attempt = 0; ; attempt++) {
    try {
      await git(repo.root, [...STAGE_CONFIG, 'add', '--all'], { env });
      const r = await git(repo.root, [...STAGE_CONFIG, 'write-tree', '--missing-ok'], { env });
      return r.out.trim();
    } catch (e) {
      // Another hook of the same session holding the scratch index lock.
      if (attempt < 2 && /index\.lock|Unable to create/i.test(e.message)) { await new Promise((ok) => setTimeout(ok, 250)); continue; }
      throw e;
    }
  }
}

// Environment for reading snapshot trees: the given stores, then the repo.
function readEnv(repo, stores) {
  const [first, ...rest] = stores.map((s) => path.join(s, 'objects'));
  return { GIT_OBJECT_DIRECTORY: first, GIT_ALTERNATE_OBJECT_DIRECTORIES: [...rest, repo.objects].join(path.delimiter) };
}

// Remove session folders not written to for KEEP_DAYS days.
function sweep(data, keep) {
  const dir = path.join(data, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  for (const n of names) {
    const d = path.join(dir, n);
    if (d === keep) continue;
    try {
      const ev = path.join(d, 'events.jsonl');
      const t = fs.existsSync(ev) ? fs.statSync(ev).mtimeMs : fs.statSync(d).mtimeMs;
      if (t < cutoff) fs.rmSync(d, { recursive: true, force: true });
    } catch { /* leave it */ }
  }
}

const tmpStore = () => fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-now-'));

module.exports = { locateRepo, head, snapshot, readEnv, sweep, sessionDir, repoKey, inside, tmpStore, PROMPT_CHARS, KEEP_DAYS };
