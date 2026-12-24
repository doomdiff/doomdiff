'use strict';
// The undo must never lose work. These run the exact text doomdiff prints, line
// by line, on throwaway repositories, then the printed way back, and compare.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write, snapshotGitDir } = require('./fixture');
const { countUnread } = require('../src/graph');

const BIN = path.join(__dirname, '..', 'bin.js');
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function repo(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-undo-')); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  g('config', 'core.autocrlf', 'false'); g('config', 'user.name', 't'); g('config', 'user.email', 't@example.invalid');
  for (const [f, t] of Object.entries({ 'src/app.ts': 'export const a = 1;\n', ...files })) write(d, f, t);
  g('add', '-A'); g('commit', '-qm', 'base'); g('checkout', '-qb', 'work');
  write(d, 'src/app.ts', 'export const a = 2;\n'); // named by the task: must survive everything
  return { d, g };
}
const report = (d) => {
  const r = spawnSync(process.execPath, [BIN, '--task', 'fix app.ts'], { cwd: d, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.strictEqual(r.status, 1, r.stderr);
  return r.stdout;
};
// Through git's own shell, so it is the pasted text that is tested, quotes included.
const paste = (d, text) => spawnSync('git', ['-c', 'alias.paste=!eval "$DOOMDIFF_PASTE"', 'paste'], { cwd: d, encoding: 'utf8', env: { ...process.env, DOOMDIFF_PASTE: text } });
const commands = (out) => out.split('\n').map((l) => l.slice(16)).filter((l) => l.startsWith('git '));
const ways = (out) => [...out.matchAll(/[Tt]o get them back: (git .*?)(?: {2}\(|$)/gm)].map((m) => m[1]);
const read = (d, f) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return null; } };
function undo(d, out) {
  for (const c of commands(out)) { const r = paste(d, c); assert.strictEqual(r.status, 0, `${c}\n${r.stderr}`); }
}
function back(d, out) {
  assert.ok(ways(out).length, 'the report must print a way back');
  for (const c of ways(out)) { const r = paste(d, c); assert.strictEqual(r.status, 0, `${c}\n${r.stderr}`); }
}

test('an uncommitted edit survives the undo, and comes back', () => {
  const { d } = repo({ 'src/other.ts': 'export const o = 1;\n' });
  const mine = 'export const o = 1;\n// MY UNCOMMITTED WORK\n';
  write(d, 'src/other.ts', mine);
  const before = snapshotGitDir(d);
  const out = report(d);
  assert.strictEqual(snapshotGitDir(d), before, 'printing it writes nothing');
  undo(d, out);
  assert.strictEqual(read(d, 'src/other.ts'), 'export const o = 1;\n', 'reverted');
  back(d, out);
  assert.strictEqual(read(d, 'src/other.ts'), mine, 'recovered');
  assert.strictEqual(read(d, 'src/app.ts'), 'export const a = 2;\n');
});

test('every kind of file at once: contents after the way back equal contents before', () => {
  const { d, g } = repo({ 'both.ts': 'base\n', 'mm.ts': 'base\n', 'app/[id]/p.ts': 'base\n', 'app/i/p.ts': 'base\n', 'old.ts': 'a file that is renamed\nwith enough lines\nto be seen as one\n', 'gone.ts': 'base\n', 'with space.ts': 'base\n' });
  write(d, 'both.ts', 'committed\n'); write(d, 'branch.ts', 'committed\n');
  g('add', 'both.ts', 'branch.ts'); g('commit', '-qm', 'on the branch');
  write(d, 'both.ts', 'committed\nand edited\n'); // stash pop would leave conflict markers here
  write(d, 'branch.ts', 'committed\nand edited\n'); // new on the branch, then edited
  write(d, 'mm.ts', 'staged\n'); g('add', 'mm.ts'); write(d, 'mm.ts', 'staged\nand edited\n');
  write(d, 'app/[id]/p.ts', 'edited\n');
  write(d, 'with space.ts', 'edited\n');
  write(d, 'staged-new.ts', 'staged new\n'); g('add', 'staged-new.ts');
  write(d, 'untracked.ts', 'untracked\n');
  g('mv', 'old.ts', 'renamed.ts');
  fs.rmSync(path.join(d, 'gone.ts'));
  const names = ['both.ts', 'branch.ts', 'mm.ts', 'app/[id]/p.ts', 'with space.ts', 'staged-new.ts', 'untracked.ts', 'renamed.ts', 'app/i/p.ts', 'src/app.ts'];
  const before = names.map((f) => [f, read(d, f)]);
  const out = report(d);
  undo(d, out);
  for (const f of ['both.ts', 'mm.ts', 'app/[id]/p.ts', 'with space.ts', 'gone.ts']) assert.strictEqual(read(d, f), 'base\n', f);
  for (const f of ['branch.ts', 'staged-new.ts', 'untracked.ts', 'renamed.ts']) assert.strictEqual(read(d, f), null, `${f} is gone`);
  assert.strictEqual(read(d, 'src/app.ts'), 'export const a = 2;\n', 'in scope: untouched');
  back(d, out);
  assert.deepStrictEqual(names.map((f) => [f, read(d, f)]), before);
});

test('an older stash of yours is never touched or used', () => {
  const { d, g } = repo({ 'src/other.ts': 'base\n' });
  write(d, 'src/other.ts', 'OLD STASH\n'); g('stash', 'push', '-q', '-m', 'mine', '--', 'src/other.ts');
  write(d, 'src/other.ts', 'committed\n'); g('commit', '-qm', 'c', '--', 'src/other.ts');
  const out = report(d); // nothing out of scope is uncommitted: the stash saves nothing
  assert.match(out, /nothing in these files is uncommitted now, so the stash has nothing to save\. To get them back: git restore --source=HEAD -- src\/other\.ts/);
  undo(d, out); back(d, out);
  assert.strictEqual(read(d, 'src/other.ts'), 'committed\n', 'not the old stash');
  assert.strictEqual(g('stash', 'list').trim().split('\n').length, 1);
});

test('new files committed on the branch: git clean is needed, and says git keeps a copy', () => {
  const { d, g } = repo({});
  write(d, 'extra.ts', 'x\n'); g('add', 'extra.ts'); g('commit', '-qm', 'c');
  const out = report(d);
  assert.match(out, /^undo new files  deletes 1 file this session added\. It is committed on this branch, so git keeps a copy\.$/m);
  undo(d, out);
  assert.strictEqual(read(d, 'extra.ts'), null);
  back(d, out);
  assert.strictEqual(read(d, 'extra.ts'), 'x\n');
});

test('where a stash cannot save a file, the file is left out and the report says so', () => {
  // An unrelated git add -N file makes every git stash fail.
  const a = repo({ 'src/other.ts': 'base\n', 'src/done.ts': 'base\n' });
  write(a.d, 'src/done.ts', 'committed\n'); a.g('commit', '-qm', 'c', '--', 'src/done.ts');
  write(a.d, 'src/other.ts', 'MINE\n'); write(a.d, 'src/app.test.ts', 'x\n'); a.g('add', '-N', 'src/app.test.ts');
  write(a.d, 'fresh.ts', 'FRESH\n');
  let out = report(a.d);
  assert.ok(!/git stash push/.test(out), 'no stash that would fail');
  assert.match(out, /undo leaves out 1 file it could lose \(uncommitted edits, and git stash cannot run while src\/app\.test\.ts is added with git add -N\): src\/other\.ts/);
  assert.match(out, /deletes 1 file this session added\. This cannot be undone\.\n {16}git clean -f -- fresh\.ts/, 'still a loss, still said');
  undo(a.d, out);
  assert.deepStrictEqual([read(a.d, 'src/other.ts'), read(a.d, 'src/done.ts')], ['MINE\n', 'base\n']);

  // Out of the index but still on disk: git stash would not see it.
  const b = repo({ 'src/other.ts': 'base\n' });
  b.g('rm', '-q', '--cached', 'src/other.ts'); write(b.d, 'src/other.ts', 'MINE\n');
  out = report(b.d);
  assert.match(out, /undo leaves out 1 file it could lose \(on disk but not in git's index/);
  undo(b.d, out);
  assert.strictEqual(read(b.d, 'src/other.ts'), 'MINE\n');

  // Staged, then edited: git rm --cached refuses, and the rest of the block would misfire.
  const c = repo({});
  write(c.d, 'am.ts', 'one\n'); c.g('add', 'am.ts'); write(c.d, 'am.ts', 'two\n');
  out = report(c.d);
  assert.match(out, /undo leaves out 1 file it could lose \(staged and then edited again/);
  undo(c.d, out);
  assert.strictEqual(read(c.d, 'am.ts'), 'two\n');
});

test('an undo says it does not check types; no undo, no such line', () => {
  const { d } = repo({ 'src/other.ts': 'base\n' });
  assert.ok(!/does not check types/.test(report2(d)), 'nothing out of scope');
  write(d, 'src/other.ts', 'edited\n');
  assert.match(report(d), /^not checked {5}the undo keeps imports working but does not check types: run the type checker and the tests after it$/m);
});
const report2 = (d) => spawnSync(process.execPath, [BIN, '--task', 'fix app.ts'], { cwd: d, encoding: 'utf8' }).stdout;

test('a Python repo with a deleted imported file is not silent', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-py-')); cleanup.push(d);
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'app.py', 'import util\n'); write(d, 'util.py', 'x = 1\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  const run = () => spawnSync(process.execPath, [BIN], { cwd: d, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const line = (n) => new RegExp(`^not checked {5}${n} in a language doomdiff does not read \\(\\.py\\), so their imports were not checked, e\\.g\\. app\\.py\\. It knows a fixed list of languages; any outside that list are not detected$`, 'm');
  assert.match(run().stdout, line('2 files'), 'even with no changes at all');
  fs.rmSync(path.join(d, 'util.py'));
  const r = run();
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, line('1 file'));
});

test('the widened list: C, Dart, shell and the rest each count, whatever the case', () => {
  const exts = 'vue svelte astro mdx py go rb java rs php cs swift kt kts c h cpp hpp cc m mm dart scala ex exs erl lua pl r R sh sql groovy clj hs ml zig nim'.split(' ');
  for (const e of exts) assert.strictEqual((countUnread([`src/x.${e}`]) || {}).n, 1, e);
  assert.strictEqual(countUnread(['a.ts', 'b.js', 'c.json', 'd.md', 'e.css', 'Makefile', 'node_modules/x/y.c', 'html', 'x.html']), null);
});

test('unread languages: counted by kind, never from node_modules, and no commit groups on their own', () => {
  const { d, g } = repo({ 'src/a.vue': '<script></script>\n', 'tool.go': 'package main\n', 'z.go': 'package main\n', 'node_modules/x/y.py': 'x\n', 'README.md': 'x\n' });
  g('commit', '-qam', 'one'); write(d, 'src/b.ts', 'export {};\n'); g('add', 'src/b.ts'); g('commit', '-qm', 'two');
  const r = spawnSync(process.execPath, [BIN], { cwd: d, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /3 files in a language doomdiff does not read \(2 \.go, 1 \.vue\), so their imports were not checked, e\.g\. src\/a\.vue/);
  assert.ok(!/^groups/m.test(r.stdout), 'this line alone must not turn the groups on');
});
