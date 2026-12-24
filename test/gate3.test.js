'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { buildFixture, makeGit, write, snapshotGitDir } = require('./fixture');
const { analyse } = require('../src/run');
const { resolveTask } = require('../src/checks/taskScope');

const BIN = path.join(__dirname, '..', 'bin.js');
const run = (cwd, args = []) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Run printed undo commands ourselves, on a throwaway repo. doomdiff never does.
function runUndo(dir, undo, { safe = true, destructive }) {
  if (safe) for (const c of undo.safe) execFileSync(c.argv[0], c.argv.slice(1), { cwd: dir, stdio: 'pipe' });
  if (destructive && undo.saveNew) execFileSync(undo.saveNew.argv[0], undo.saveNew.argv.slice(1), { cwd: dir, stdio: 'pipe' });
  if (destructive && undo.destructive) execFileSync(undo.destructive.argv[0], undo.destructive.argv.slice(1), { cwd: dir, stdio: 'pipe' });
}
const remaining = async (dir) => (await analyse({ cwd: dir, since: 'main' })).report.changes.map((c) => `${c.status} ${c.path}`).sort();

test('task tokens: conservative matching', () => {
  const pool = new Set([
    'src/app.ts', 'src/ui/Button.tsx', 'src/a/utils.ts', 'src/b/utils.ts', 'src/index.ts',
    'src/auth/login.ts', 'src/auth/session.ts', 'app/[id]/page.tsx', 'src/update.ts',
  ]);
  const r = resolveTask('Fix app.ts, tidy `Button` and utils; see src\\auth\\ and app/[id]/page.tsx. Also update index, and docs/missing.md (e.g. https://x.io/a.ts)', pool);
  assert.deepStrictEqual([...r.seeds.keys()].sort(), ['app/[id]/page.tsx', 'src/app.ts', 'src/auth/login.ts', 'src/auth/session.ts', 'src/ui/Button.tsx']);
  assert.deepStrictEqual(r.ambiguous, [{ token: 'utils', count: 2 }]);
  assert.deepStrictEqual(r.notFound, ['docs/missing.md']);
});

test('outside scope on the trap repo, one hop through the merge-base graph', async () => {
  const dir = buildFixture(); cleanup.push(dir);
  const { report } = await analyse({ cwd: dir, since: 'main', task: 'fix the crash in app.ts' });
  assert.deepStrictEqual(report.outsideScope.seeds, [{ file: 'src/app.ts', token: 'app.ts' }]);
  // old.ts and widget.ts: app.ts imported them at the merge-base -> in scope.
  assert.deepStrictEqual(report.outsideScope.inScope, { named: 0, byImport: 2, tests: 0 });
  assert.deepStrictEqual(report.outsideScope.outside.map((c) => c.path).sort(), [
    '.github/workflows/ci.yml', 'package-lock.json', 'package.json', 'src/d.ts', 'src/helpers/index.ts', 'src/new.ts',
  ]);
});

test('undo is split, never run, and reverts only out-of-scope files', async () => {
  const dir = buildFixture(); cleanup.push(dir);
  const before = snapshotGitDir(dir);
  const r = run(dir, ['--task', 'fix the crash in app.ts']);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(snapshotGitDir(dir), before, 'doomdiff must not run the undo commands');
  assert.match(r.stdout, /^undo {12}git stash push -m "doomdiff undo [\d :-]{19}" -- \S.*\n {16}git restore --source=[0-9a-f]{12} --staged --worktree -- .*src\/util\/index\.ts\n {16}git rm --cached -q -- src\/helpers\/index\.ts\n {16}the stash holds the previous contents; if it fails, stop there\. To get them back: git restore --source='stash@\{1\}' -- /m);
  assert.match(r.stdout, /^undo new files  deletes 2 files this session added\. Run the stash first, and stop if it fails: git clean on its own cannot be undone\.\n {16}git stash push -u -m "doomdiff undo new files [\d :-]{19}" -- src\/helpers\/index\.ts src\/new\.ts\n {16}git clean -f -- src\/helpers\/index\.ts src\/new\.ts$/m);
  assert.ok(r.stdout.indexOf('\nundo ') < r.stdout.indexOf('\nundo new files'), 'safe commands come first');
  assert.ok(!/^undo {12}.*git clean/m.test(r.stdout), 'git clean never appears under the safe undo label');

  const { report } = await analyse({ cwd: dir, since: 'main', task: 'fix the crash in app.ts' });
  runUndo(dir, report.undo, { destructive: false });
  assert.deepStrictEqual(await remaining(dir), ['added src/helpers/index.ts', 'added src/new.ts', 'deleted src/lib/old.ts', 'deleted src/widget.ts']);
  runUndo(dir, report.undo, { safe: false, destructive: true });
  assert.deepStrictEqual(await remaining(dir), ['deleted src/lib/old.ts', 'deleted src/widget.ts'], 'only in-scope changes remain');
});

test('named, by-import, test files; glob-like paths use literal pathspecs', async () => {
  const d = tmp('doomdiff-scope-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/ui/Button.tsx', 'export const Button = 1;\n');
  write(d, 'src/ui/Button.test.tsx', "import { Button } from './Button';\n");
  write(d, 'app/i/page.tsx', 'export default 1;\n');
  write(d, 'app/[id]/page.tsx', 'export default 2;\n');
  write(d, 'src/other.ts', 'export const o = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  write(d, 'src/ui/Button.tsx', 'export const Button = 2;\n'); // named
  write(d, 'src/ui/Button.test.tsx', "import { Button } from './Button';\ntest();\n"); // test (also imports)
  write(d, 'app/i/page.tsx', "import { Button } from '../../src/ui/Button';\nexport default Button;\n"); // by import (new edge)
  write(d, 'app/[id]/page.tsx', 'export default 3;\n'); // outside, glob-like name
  write(d, 'src/other.ts', 'export const o = 2;\n'); // outside

  const { report } = await analyse({ cwd: d, since: 'main', task: 'make the Button bigger' });
  assert.deepStrictEqual(report.outsideScope.inScope, { named: 1, byImport: 2, tests: 0 });
  assert.deepStrictEqual(report.outsideScope.outside.map((c) => c.path).sort(), ['app/[id]/page.tsx', 'src/other.ts']);
  assert.deepStrictEqual(report.undo.safe.map((c) => c.argv.slice(0, 3)), [['git', '--literal-pathspecs', 'stash'], ['git', '--literal-pathspecs', 'restore']]);
  assert.strictEqual(report.undo.destructive, null);
  runUndo(d, report.undo, { destructive: true });
  assert.deepStrictEqual(await remaining(d), ['modified app/i/page.tsx', 'modified src/ui/Button.test.tsx', 'modified src/ui/Button.tsx'],
    'app/i/page.tsx must survive: a glob [id] would have matched it');
});

test('test file of a seed is in scope by name alone', async () => {
  const d = tmp('doomdiff-tests-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/price.ts', 'export const p = 1;\n');
  write(d, 'tests/price.spec.ts', 'it("x", () => {});\n'); // imports nothing
  g('add', '-A');
  g('commit', '-qm', 'base');
  write(d, 'tests/price.spec.ts', 'it("y", () => {});\n');
  const { report } = await analyse({ cwd: d, since: 'main', task: 'fix rounding in src/price.ts' });
  assert.deepStrictEqual(report.outsideScope.inScope, { named: 0, byImport: 0, tests: 1 });
  assert.deepStrictEqual(report.outsideScope.outside, []);
});

test('quiet: everything in scope and nothing else -> silent, exit 0', () => {
  const d = tmp('doomdiff-quiet-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/a.ts', "import { b } from './b';\nexport const a = b;\n");
  write(d, 'src/b.ts', 'export const b = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  write(d, 'src/a.ts', "import { b } from './b';\nexport const a = b + 1;\n");
  write(d, 'src/b.ts', 'export const b = 2;\n');
  const r = run(d, ['--task', 'change a.ts']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('task naming no file: says so, does not guess', () => {
  const d = tmp('doomdiff-noname-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/a.ts', 'export const a = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  write(d, 'src/a.ts', 'export const a = 2;\n');
  const r = run(d, ['--task', 'make it faster']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^not checked {5}--task named no file doomdiff could find, so scope was not checked\n {16}name a path to check scope, e\.g\. --task "redesign src\/components\/"$/m);
  assert.match(r.stdout, /^doomdiff {8}1 not checked$/m, 'the hint is part of one not-checked entry');
  assert.ok(!r.stdout.includes('outside scope') && !r.stdout.includes('undo'));
});

test('report leads with a factual headline, then still imported before outside scope', () => {
  const dir = buildFixture(); cleanup.push(dir);
  const r = run(dir, ['--task', 'fix the crash in app.ts']);
  const lines = r.stdout.split('\n');
  assert.strictEqual(lines[0], 'doomdiff        3 imports dangling · 6 of 8 files outside scope · 6 quiet additions');
  // Every finding ends with the name of its failure pattern.
  const labelled = (l) => r.stdout.split('\n').filter((x) => x.endsWith(`[${l}]`)).length;
  assert.deepStrictEqual([labelled('dangling reference'), labelled('scope creep'), labelled('silent dependency'), labelled('quiet config change')], [2, 6, 3, 3]);
  const order = ['still imported', 'outside scope', 'added/changed', 'undo ', 'undo new files', 'changes', 'not checked'].map((l) => r.stdout.indexOf(`\n${l}`));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), `section order: ${order}`);
});

test('headline with only not-checked lines', () => {
  const d = tmp('doomdiff-nc-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, '.gitignore', '.env\n');
  write(d, 'a.ts', 'export {};\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  write(d, '.env', 'X=1\n');
  const r = run(d);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, 'doomdiff        1 not checked\n\nnot checked     .env is gitignored, no baseline to compare\n');
});


// Regression: a case from a real branch. The undo once deleted a file that an in-scope
// page imported, creating the exact defect doomdiff reports.
test('undo never touches a file an in-scope file imports; says why', async () => {
  const d = tmp('doomdiff-kept-'); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/ui/Button.tsx', 'export const Button = 1;\n');
  write(d, 'app/orders/[id]/page.tsx', "import { Button } from '../../../src/ui/Button';\nimport { f } from '../../../lib/fetch';\nexport default [Button, f];\n");
  write(d, 'lib/fetch.ts', 'export const f = 1;\n');
  write(d, 'src/other.ts', 'export const o = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  // session
  write(d, 'src/ui/Button.tsx', 'export const Button = 2;\n'); // named
  write(d, 'app/orders/[id]/page.tsx', [
    "import { Button } from '../../../src/ui/Button';",
    "import { f } from '../../../lib/fetch';",
    "import { parse } from '../../../lib/parse';",
    "import { maybe } from '~/lib/maybe';", // alias doomdiff cannot resolve
    'export default [Button, f, parse, maybe];',
  ].join('\n') + '\n'); // in scope by import (Button)
  write(d, 'lib/fetch.ts', 'export const f = 2;\n'); // modified, imported by in-scope page
  write(d, 'lib/parse.ts', "import { deep } from './deep';\nexport const parse = deep;\n"); // new, imported by in-scope page
  write(d, 'lib/deep.ts', 'export const deep = 1;\n'); // new, imported only by a kept file
  write(d, 'lib/maybe.ts', 'export const maybe = 1;\n'); // new, maybe imported via unresolved alias
  write(d, 'lib/orphan.ts', 'export const orphan = 1;\n'); // new, unrelated
  write(d, 'src/other.ts', 'export const o = 2;\n'); // modified, unrelated

  const { report } = await analyse({ cwd: d, since: 'main', task: 'make the Button bigger' });
  assert.deepStrictEqual(report.outsideScope.outside.map((c) => c.path).sort(),
    ['lib/deep.ts', 'lib/fetch.ts', 'lib/maybe.ts', 'lib/orphan.ts', 'lib/parse.ts', 'src/other.ts'], 'kept files are still reported as outside scope');
  const kept = Object.fromEntries(report.undo.kept.map((k) => [k.file, k.importers.map((i) => `${i.via}:${i.file}`)]));
  assert.deepStrictEqual(kept, {
    'lib/fetch.ts': ['in scope:app/orders/[id]/page.tsx'],
    'lib/parse.ts': ['in scope:app/orders/[id]/page.tsx'],
    'lib/maybe.ts': ['unresolved:app/orders/[id]/page.tsx'],
    'lib/deep.ts': ['kept:lib/parse.ts'],
  });
  const inUndo = [...report.undo.safe, report.undo.destructive].filter(Boolean).flatMap((c) => c.argv);
  for (const k of Object.keys(kept)) assert.ok(!inUndo.includes(k), `${k} must not appear in any undo command`);
  assert.ok(inUndo.includes('src/other.ts') && inUndo.includes('lib/orphan.ts'));

  const r = run(d, ['--task', 'make the Button bigger']);
  assert.match(r.stdout, /^kept {12}lib\/fetch\.ts\n {18}kept out of undo: imported by app\/orders\/\[id\]\/page\.tsx, in scope$/m);
  assert.match(r.stdout, /^ {16}lib\/deep\.ts\n {18}kept out of undo: imported by lib\/parse\.ts, also kept$/m);
  assert.match(r.stdout, /kept out of undo: possibly imported by app\/orders\/\[id\]\/page\.tsx \(import could not be resolved\)/);

  // Run every printed command on this throwaway repo: nothing may dangle after.
  runUndo(d, report.undo, { destructive: true });
  const after = await analyse({ cwd: d, since: 'main', task: 'make the Button bigger' });
  assert.deepStrictEqual(after.report.stillImported, []);
  for (const k of Object.keys(kept)) assert.ok(fs.existsSync(path.join(d, k)), `${k} still exists`);
  assert.ok(!fs.existsSync(path.join(d, 'lib/orphan.ts')));
});
