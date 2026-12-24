'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildFixture, makeGit, write, snapshotGitDir } = require('./fixture');

const BIN = path.join(__dirname, '..', 'bin.js');
const run = (cwd, args = []) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function tinyRepo(mutate) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-g4-')); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, '.gitignore', '.env\n');
  write(d, 'src/a.ts', 'export const a = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  mutate(d);
  return d;
}

test('--json on the trap repo: full report, undo marked never-run, same exit code', () => {
  const dir = buildFixture(); cleanup.push(dir);
  const before = snapshotGitDir(dir);
  const r = run(dir, ['--json', '--task', 'fix the crash in app.ts']);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(snapshotGitDir(dir), before);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.status, 'findings');
  assert.strictEqual(j.schema, 1);
  assert.deepStrictEqual(j.headline, ['3 imports dangling', '6 of 8 files outside scope', '6 quiet additions']);
  assert.strictEqual(j.stillImported.length, 2);
  assert.strictEqual(j.outsideScope.task, 'fix the crash in app.ts');
  assert.strictEqual(j.outsideScope.outside.length, 6);
  assert.strictEqual(j.undo.neverRun, true);
  assert.deepStrictEqual(j.undo.destructive.argv.slice(0, 3), ['git', 'clean', '-f']);
  assert.strictEqual(j.undo.destructive.deletes, 2);
  assert.ok(j.undo.safe.every((c) => !c.argv.includes('clean')));
  assert.strictEqual(j.changes.length, 8);
  assert.ok(!('timing' in j));
});

test('--json always prints: clean and not-fully-checked statuses', () => {
  const clean = tinyRepo((d) => write(d, 'src/a.ts', 'export const a = 2;\n'));
  let r = run(clean, ['--json']);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(JSON.parse(r.stdout).status, 'clean');
  assert.strictEqual(run(clean).stdout, '', 'text mode stays silent');

  const partial = tinyRepo((d) => write(d, '.env', 'X=1\n'));
  r = run(partial, ['--json', '--timing']);
  assert.strictEqual(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.status, 'not-fully-checked');
  assert.deepStrictEqual(j.notChecked, ['.env is gitignored, no baseline to compare']);
  assert.ok(j.timing.totalMs > 0);
});

test('--help and --version work outside a repository; bad args exit 2', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-norepo-')); cleanup.push(outside);
  let r = run(outside, ['--help']);
  assert.strictEqual(r.status, 0);
  for (const s of ['No model calls', 'dynamic imports', 'gitignored .env', 'yarn.lock', 'No monorepo', 'JavaScript and TypeScript', 'never run']) {
    assert.ok(r.stdout.includes(s), `--help mentions ${s}`);
  }
  r = run(outside, ['--version']);
  assert.match(r.stdout, /^\d+\.\d+\.\d+\n$/);
  r = run(outside, []);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /not inside a git repository/);
  r = run(outside, ['--frobnicate']);
  assert.strictEqual(r.status, 2);
  r = run(outside, ['--task']);
  assert.strictEqual(r.status, 2);
});
