'use strict';
// A file that changed and was not reported is the worst failure doomdiff can have.
// git decides "unchanged" from a file's size and modified time, and only looks at
// the contents when the file is as new as the index file itself. These tests set
// the times by hand, so the condition is there every run and not one run in five:
//
//   same second   the file was edited in the second the index was written. git copes,
//                 by comparing with the index file's own modified time. doomdiff once
//                 copied the index, and on Linux a copy gets a new modified time.
//   put back      the old modified time was restored after a same-size edit (cp -p,
//                 rsync -t). git itself is blind to this one, and so is doomdiff.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write, snapshotGitDir } = require('./fixture');
const { analyse } = require('../src/run');
const store = require('../src/plugin/store');

const BIN = path.join(__dirname, '..', 'bin.js');
const T = 1700000000; // seconds
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); cleanup.push(d); return d; };
const at = (f, t) => fs.utimesSync(f, t, t);

// a.ts and b.ts edited to the same size with the same modified time; c.ts untouched.
function sameSize(indexTime, files = { 'a.ts': 'export const x = 1;\n', 'b.ts': 'export const y = 1;\n', 'c.ts': 'export const z = 1;\n' }) {
  const d = tmp('doomdiff-same-');
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  // On Linux and macOS git also compares the change time, which no program can set.
  // In real life both edits are in one second; here that check is turned off instead.
  g('config', 'core.trustctime', 'false'); g('config', 'core.autocrlf', 'false');
  g('config', 'user.name', 't'); g('config', 'user.email', 't@example.invalid');
  for (const [f, text] of Object.entries(files)) { write(d, f, text); at(path.join(d, f), T); }
  g('add', '-A'); g('commit', '-qm', 'base');
  for (const f of ['a.ts', 'b.ts']) { write(d, f, files[f].replace('1', '2')); at(path.join(d, f), T); }
  at(path.join(d, '.git', 'index'), indexTime);
  return { d, g };
}
const seen = async (d) => (await analyse({ cwd: d, since: 'main' })).report.changes.map((c) => `${c.status} ${c.path}`).sort();
// Copies get a new modified time, as they do on Linux.
async function asOnLinux(fn) {
  const real = fs.copyFileSync;
  fs.copyFileSync = (a, b, ...r) => { real(a, b, ...r); const n = new Date(); fs.utimesSync(b, n, n); };
  try { return await fn(); } finally { fs.copyFileSync = real; }
}

test('same-size edits are reported on every run, in process and from the command line', async () => {
  const { d } = sameSize(T);
  const before = snapshotGitDir(d);
  for (let i = 0; i < 3; i++) assert.deepStrictEqual(await seen(d), ['modified a.ts', 'modified b.ts'], `run ${i + 1}`);
  const j = JSON.parse(spawnSync(process.execPath, [BIN, '--json'], { cwd: d, encoding: 'utf8' }).stdout);
  assert.deepStrictEqual(j.changes.map((c) => c.path).sort(), ['a.ts', 'b.ts']);
  assert.strictEqual(snapshotGitDir(d), before, '.git untouched');
});

test('same-size edits are reported when the index copy gets a new modified time, as on Linux', async () => {
  const { d } = sameSize(T);
  assert.deepStrictEqual(await asOnLinux(() => seen(d)), ['modified a.ts', 'modified b.ts']);
});

test('same-size edits are reported next to a new file, which makes git write the index copy again', async () => {
  const { d } = sameSize(T);
  write(d, 'new.ts', 'export const n = 1;\n');
  assert.deepStrictEqual(await asOnLinux(() => seen(d)), ['added new.ts', 'modified a.ts', 'modified b.ts']);
});

test("the plugin's snapshots hold what is on disk, the first and the next", async () => {
  const { d } = sameSize(T);
  const repo = await store.locateRepo(d);
  const s = tmp('doomdiff-store-');
  const show = (tree, f) => spawnSync('git', ['show', `${tree}:${f}`], { cwd: d, encoding: 'utf8', env: { ...process.env, ...store.readEnv(repo, [s]) } }).stdout;
  const first = await asOnLinux(() => store.snapshot(repo, s));
  assert.deepStrictEqual(['a.ts', 'b.ts', 'c.ts'].map((f) => show(first, f)), ['export const x = 2;\n', 'export const y = 2;\n', 'export const z = 1;\n']);
  // Straight after a snapshot, with no pause: often the same second.
  for (const n of [3, 4, 5]) {
    write(d, 'a.ts', `export const x = ${n};\n`);
    assert.strictEqual(show(await asOnLinux(() => store.snapshot(repo, s)), 'a.ts'), `export const x = ${n};\n`);
  }
});

test('an edit with its old modified time put back: doomdiff sees what git sees, no less', async () => {
  const { d, g } = sameSize(T + 100);
  const git = g('diff', '--name-only').trim().split('\n').filter(Boolean).map((f) => `modified ${f}`);
  assert.deepStrictEqual(await asOnLinux(() => seen(d)), git);
});

test('--json names the right commits: the ref, the merge-base and HEAD are three different ones', () => {
  const d = tmp('doomdiff-refs-');
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  const commit = (f) => { write(d, f, `${f}\n`); g('add', '-A'); g('commit', '-qm', f); return g('rev-parse', 'HEAD').trim(); };
  const base = commit('one.ts');
  g('checkout', '-qb', 'work'); const head = commit('two.ts');
  g('checkout', '-q', 'main'); const main = commit('three.ts');
  g('checkout', '-q', 'work');
  const j = JSON.parse(spawnSync(process.execPath, [BIN, '--json'], { cwd: d, encoding: 'utf8' }).stdout);
  assert.deepStrictEqual(j.base, { ref: 'main', refSha: main, mergeBase: base, head });
  assert.strictEqual(path.resolve(j.root).toLowerCase(), path.resolve(g('rev-parse', '--show-toplevel').trim()).toLowerCase());
});

test('files git was told to ignore changes to are named, not passed over in silence', async () => {
  const { d, g } = sameSize(T);
  g('update-index', '--assume-unchanged', 'a.ts'); g('update-index', '--skip-worktree', 'b.ts');
  const { report } = await analyse({ cwd: d, since: 'main' });
  assert.deepStrictEqual(report.notChecked, ['2 files marked assume-unchanged or skip-worktree, so git hides any change to them, e.g. a.ts']);
  fs.rmSync(path.join(d, 'b.ts')); // as in a sparse checkout: not on disk, nothing to see
  assert.match((await analyse({ cwd: d, since: 'main' })).report.notChecked.join(), /^1 file marked .* change to it, e\.g\. a\.ts$/);
});
