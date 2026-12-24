'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { write } = require('./fixture');
const { analyse } = require('../src/run');

const BIN = path.join(__dirname, '..', 'bin.js');
const run = (cwd, args = []) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function repo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-groups-')); cleanup.push(d);
  const g = (args, env = {}) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], {
    cwd: d, stdio: 'pipe', env: { ...process.env, ...env },
  }).toString();
  g(['init', '-q', '-b', 'main']);
  write(d, 'src/app/page.tsx', "export default 1;\n");
  write(d, 'src/lib/util.ts', 'export const u = 1;\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'base']);
  g(['checkout', '-qb', 'redesign']);
  const commit = (msg, files, env) => {
    for (const [f, text] of Object.entries(files)) write(d, f, text);
    g(['add', '-A']);
    g(['commit', '-qm', msg], env);
  };
  return { d, g, commit };
}

// A common shape: two theme commits that import each other, and a feature
// commit that touches nothing they touch.
function themeAndFeature() {
  const r = repo();
  r.commit('new theme: dashboard', {
    'src/components/theme-home.tsx': 'export const Home = 1;\n',
    'src/components/theme-tokens.tsx': 'export const theme = 1;\n',
    'src/app/page.tsx': "import { Home } from '../components/theme-home';\nexport default Home;\n",
    'src/app/globals.css': 'body { color: black; }\n',
  });
  r.commit('new theme: settings', {
    'src/components/theme-settings.tsx': "import { theme } from './theme-tokens';\nexport const C = theme;\n",
  });
  r.commit('add usage report', {
    'src/lib/usage-report.ts': "import { u } from './util';\nexport const plan = u;\n",
    'src/lib/usage-report.test.ts': "import { plan } from './usage-report';\n",
  });
  write(r.d, '.env.example', 'X=1\n'); // something else to say, so the report is not silent
  return r;
}

test('groups by first commit, flags the group that connects to nothing', async () => {
  const { d } = themeAndFeature();
  const r = run(d, ['--task', 'redesign the app in the new theme']);
  assert.strictEqual(r.status, 1, r.stderr); // .env.example is a quiet addition
  const lines = r.stdout.split('\n');
  const at = lines.findIndex((l) => l.startsWith('groups '));
  const want = [
    /^groups {10}4 groups of changes on this branch, by the commit each file first appeared in$/,
    /^ {16}"new theme: dashboard" +4 files {2}[0-9a-f]{7}$/,
    /^ {16}"add usage report" +2 files {2}[0-9a-f]{7}$/,
    /^ {18}connects to nothing else in the branch$/,
    /^ {16}"new theme: settings" +1 file {3}[0-9a-f]{7}$/,
    /^ {16}\(not committed yet\) +1 file$/,
    /^$/,
  ];
  want.forEach((re, i) => assert.match(lines[at + i], re, `groups line ${i}`));
  assert.ok(!r.stdout.includes('outside scope'), 'groups are never scope');
  assert.ok(!/^undo/m.test(r.stdout), 'groups never produce undo commands');
  assert.match(r.stdout, /groups follow commit boundaries: a commit that mixes unrelated changes makes one mixed group/);
});

test('groups are a reading aid: no findings changes nothing, quiet run stays silent', async () => {
  const r0 = repo();
  r0.commit('new theme: dashboard', { 'src/components/a.tsx': 'export const a = 1;\n' });
  r0.commit('add plan', { 'src/lib/plan.ts': 'export const p = 1;\n' });
  const quiet = run(r0.d);
  assert.strictEqual(quiet.status, 0);
  assert.strictEqual(quiet.stdout, '', 'no task, nothing found: silent, groups or not');
  const taught = run(r0.d, ['--task', 'redesign the app']);
  assert.strictEqual(taught.status, 0, 'groups are not findings');
  assert.match(taught.stdout, /^doomdiff {8}2 commit groups · 2 connect to nothing else · 2 not checked$/m);
  const j = JSON.parse(run(r0.d, ['--json', '--task', 'redesign the app']).stdout);
  assert.strictEqual(j.status, 'not-fully-checked');
  assert.strictEqual(j.groups.groups.length, 2);
  assert.strictEqual(j.undo, null);
  assert.strictEqual(j.outsideScope, null);
});

test('cap: largest groups shown, rest collapsed, a loner is never hidden', async () => {
  const r = repo();
  r.commit('big', Object.fromEntries([...Array(6)].map((_, i) => [`src/c/big${i}.ts`, "import { u } from '../lib/util';\nexport const x = u;\n"])));
  for (let i = 0; i < 6; i++) r.commit(`step ${i}`, { [`src/c/s${i}.ts`]: `import { x } from './big0';\nexport const s${i} = x;\n`, 'src/c/big0.ts': `export const x = ${i};\n` });
  r.commit('lonely', { 'src/lonely.ts': 'export const l = 1;\n' });
  write(r.d, '.env.example', 'X=1\n');
  const { report } = await analyse({ cwd: r.d, since: 'main', task: 'make it faster' });
  const g = report.groups;
  assert.deepStrictEqual(g.groups.map((x) => x.subject), ['big', 'step 0', 'step 1', 'step 2', 'step 3', 'lonely']);
  assert.deepStrictEqual(g.collapsed, { groups: 3, files: 3 });
  assert.strictEqual(g.groups.find((x) => x.subject === 'lonely').connectsToNothing, true);
  assert.ok(g.groups.filter((x) => x.subject !== 'lonely').every((x) => !x.connectsToNothing));
  assert.match(run(r.d, ['--task', 'make it faster']).stdout, /^ {16}\+ 3 smaller groups \(3 files\)$/m);
});

test('one squashed commit: says so and stops', async () => {
  const r = repo();
  r.commit('everything at once', { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n', '.env.example': 'X=1\n' });
  const out = run(r.d, ['--task', 'make it faster']).stdout;
  assert.match(out, /^groups {10}all 3 changed files are in one commit, [0-9a-f]{7} "everything at once", so there is nothing to group$/m);
  assert.match(out, /the branch is a single commit \(squashed\?\), so its files cannot be grouped by commit/);
});

test('rebased commits are stated as a weakness', async () => {
  const r = repo();
  const later = { GIT_AUTHOR_DATE: '2026-01-01T10:00:00Z', GIT_COMMITTER_DATE: '2026-02-01T10:00:00Z' };
  r.commit('one', { 'src/a.ts': 'export const a = 1;\n' }, later);
  r.commit('two', { 'src/b.ts': 'export const b = 1;\n', '.env.example': 'X=1\n' }, later);
  const { report } = await analyse({ cwd: r.d, since: 'main', task: 'make it faster' });
  assert.ok(report.notChecked.includes('2 of 2 commits were committed later than written (rebased or amended?), so commit order may not be the order the work was done'));
});

test('a resolved task means scope, not groups', async () => {
  const { d } = themeAndFeature();
  const { report } = await analyse({ cwd: d, since: 'main', task: 'redesign src/components/' });
  assert.strictEqual(report.groups, null);
  assert.ok(report.outsideScope.outside.length > 0);
});
