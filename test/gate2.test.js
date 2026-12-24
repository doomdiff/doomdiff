'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildFixture, snapshotGitDir, makeGit, write } = require('./fixture');
const { analyse } = require('../src/run');
const { extractImports } = require('../src/imports');

const BIN = path.join(__dirname, '..', 'bin.js');
const run = (cwd, args = []) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

const dir = buildFixture();
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('change set: merge-base, untracked files, renames, line counts', async () => {
  const { report } = await analyse({ cwd: dir, since: 'main' });
  const by = Object.fromEntries(report.changes.map((c) => [c.path, c]));
  assert.ok(!by['src/mainonly.ts'], 'commits on main after the branch point are not reported');
  assert.strictEqual(by['src/new.ts'].status, 'added');
  assert.strictEqual(by['src/new.ts'].added, 2);
  assert.strictEqual(by['src/helpers/index.ts'].status, 'renamed');
  assert.strictEqual(by['src/helpers/index.ts'].oldPath, 'src/util/index.ts');
  assert.strictEqual(by['src/lib/old.ts'].status, 'deleted');
  assert.strictEqual(by['src/widget.ts'].status, 'deleted');
});

test('still imported: exact importers, nothing more', async () => {
  const { report } = await analyse({ cwd: dir, since: 'main' });
  const got = report.stillImported.map((g) => [g.path, g.status, g.importers.map((i) => `${i.file}:${i.line} ${i.spec}`)]);
  assert.deepStrictEqual(got, [
    ['src/lib/old.ts', 'deleted', ['src/app.ts:1 ./lib/old', 'src/pages/home.tsx:3 @/lib/old.js']],
    ['src/util/index.ts', 'renamed', ['src/c.ts:1 ./util']],
  ]);
});

test('quiet additions: deps, scripts, silent lockfile bump, CI', async () => {
  const { report } = await analyse({ cwd: dir, since: 'main' });
  const kinds = report.quietAdditions.map((f) => `${f.kind}:${f.name || f.file}`);
  assert.deepStrictEqual(kinds.sort(), [
    'CI workflow:.github/workflows/ci.yml',
    'dependency added:zod',
    'lockfile version:react',
    'lockfile:package-lock.json',
    'script added:deploy',
    'script changed:build',
  ].sort());
});

test('not checked: ignored .env and dynamic import are stated', async () => {
  const { report } = await analyse({ cwd: dir, since: 'main' });
  assert.ok(report.notChecked.some((n) => n.startsWith('.env is gitignored')));
  assert.ok(report.notChecked.some((n) => n.startsWith('1 dynamic import could not be resolved')));
  assert.ok(!report.notChecked.some((n) => n.includes('@/lib/old.js')), 'a found import is not also listed as unchecked');
});

test('never writes to the inspected repository', async () => {
  const before = snapshotGitDir(dir);
  const r = run(dir, ['--since', 'main']);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(snapshotGitDir(dir), before);
});

test('exit codes: unknown ref is 2 with a suggestion', async () => {
  const r = run(dir, ['--since', 'nope']);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /unknown ref 'nope'.*--since main/);
});

test('clean branch: silent, exit 0', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-clean-'));
  try {
    const g = makeGit(d);
    g('init', '-q', '-b', 'main');
    write(d, 'src/a.ts', "import './b';\n");
    write(d, 'src/b.ts', 'export {};\n');
    g('add', '-A');
    g('commit', '-qm', 'x');
    write(d, 'src/b.ts', 'export const b = 1;\n');
    const r = run(d, ['--since', 'main']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('import extraction edge cases', async () => {
  const src = [
    "import a, { b as c } from './a';",
    "import type { T } from './types';",
    "import './side-effect.css';",
    "export * as ns from './ns';",
    "export {\n  x,\n  y,\n} from './multi';",
    "const z = require('./req');",
    "const lazy = import('./lazy');",
    "const notReal = 'http://example.com//comment-looking';",
    "// import nope from './commented';",
    "const dyn = require(name);",
    'import{min}from"./min"',
  ].join('\n');
  const { imports, dynamic } = extractImports(src);
  assert.deepStrictEqual(imports.map((i) => i.spec).sort(), ['./a', './lazy', './min', './multi', './ns', './req', './side-effect.css', './types'].sort());
  assert.strictEqual(dynamic.length, 1);
});

test('changes summary line: shown with findings, absent when quiet', async () => {
  const r = run(dir, ['--since', 'main']);
  assert.match(r.stdout, /^changes {9}8 files {2}\+12 −6 {3}\(--verbose to list\)$/m);
});
