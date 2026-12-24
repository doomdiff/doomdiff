'use strict';
// Builds a throwaway git repo that looks like the aftermath of an AI session:
// a deleted file still imported (relative and via a tsconfig alias), a rename
// with one importer left behind, a quiet dependency and script change, a
// lockfile bump nobody asked for, a CI edit, an ignored .env, and a main
// branch that moved on after the work branch was cut.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function write(root, rel, text) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

function makeGit(root) {
  return (...args) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
}

const lock = (versions) => JSON.stringify({
  name: 'app', lockfileVersion: 3, requires: true,
  packages: Object.fromEntries([['', { name: 'app' }], ...Object.entries(versions).map(([n, v]) => [`node_modules/${n}`, { version: v }])]),
}, null, 2);

function buildFixture(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-fixture-'))) {
  const g = makeGit(dir);
  g('init', '-q', '-b', 'main');

  write(dir, '.gitignore', '.env\nnode_modules/\n');
  write(dir, 'package.json', JSON.stringify({ name: 'app', scripts: { build: 'vite build' }, dependencies: { react: '^18.2.0' }, devDependencies: { typescript: '^5.4.0' } }, null, 2));
  write(dir, 'package-lock.json', lock({ react: '18.2.0', typescript: '5.4.0', 'loose-envify': '1.4.0' }));
  write(dir, 'tsconfig.json', '{\n  // aliases\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": { "@/*": ["src/*"] },\n  }\n}\n');
  write(dir, '.github/workflows/ci.yml', 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
  write(dir, 'src/lib/old.ts', 'export const old = 1;\n');
  write(dir, 'src/util/index.ts', 'export const util = 1;\n');
  write(dir, 'src/widget.ts', 'export const w = 1;\n');
  write(dir, 'src/widget/index.ts', 'export const w = 2;\n');
  write(dir, 'src/app.ts', "import { old } from './lib/old';\nimport { w } from './widget';\nexport const app = old + w;\n");
  write(dir, 'src/pages/home.tsx', "// home page\nimport React from 'react';\nimport { old } from '@/lib/old.js';\nexport default () => old;\n");
  write(dir, 'src/b.ts', "// import { old } from './lib/old';\n/* import x from './lib/old' */\nexport const url = 'http://x//y';\n");
  write(dir, 'src/c.ts', "const { util } = require('./util');\nmodule.exports = util;\n");
  write(dir, 'src/d.ts', "export * from './util';\n");
  write(dir, 'src/loader.ts', 'export const load = (name: string) => import(`./pages/${name}`);\n');
  write(dir, 'public/.gitkeep', ''); // the empty blob, packed below: see the gc
  g('add', '-A');
  g('commit', '-qm', 'base');

  g('checkout', '-qb', 'work');
  // main moves on after the branch was cut; none of this may be reported
  g('checkout', '-q', 'main');
  write(dir, 'src/mainonly.ts', 'export const m = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'main moved');
  g('checkout', '-q', 'work');
  // Pack everything, as on any real repo after gc. With the empty blob in a
  // pack, staging through alternates would rewrite the pack's mtime when
  // `add -N` writes the empty blob ("freshening"): the .git-unchanged test
  // catches that class of write only if the fixture has it.
  g('gc', '-q');

  // --- the "AI session" ---
  g('rm', '-q', 'src/lib/old.ts');
  g('mv', 'src/util', 'src/helpers');
  write(dir, 'src/d.ts', "export * from './helpers';\n"); // importer updated: must not be reported
  fs.rmSync(path.join(dir, 'src/widget.ts')); // widget/index.ts still satisfies './widget'
  write(dir, 'src/new.ts', 'export const fresh = 1;\nexport const two = 2;\n'); // untracked
  write(dir, 'package.json', JSON.stringify({ name: 'app', scripts: { build: 'vite build --mode staging', deploy: 'vercel --prod' }, dependencies: { react: '^18.2.0', zod: '^3.23.8' }, devDependencies: { typescript: '^5.4.0' } }, null, 2));
  write(dir, 'package-lock.json', lock({ react: '18.3.1', typescript: '5.4.0', 'loose-envify': '1.4.0', zod: '3.23.8' }));
  write(dir, '.github/workflows/ci.yml', 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n');
  write(dir, '.env', 'SECRET=1\n');
  return dir;
}

// Every file under .git with size and mtime, to prove a run wrote nothing.
function snapshotGitDir(root) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { const s = fs.statSync(p); out.push(`${path.relative(root, p)} ${s.size} ${s.mtimeMs}`); }
    }
  };
  walk(path.join(root, '.git'));
  return out.sort().join('\n');
}

module.exports = { buildFixture, snapshotGitDir, write, makeGit };

if (require.main === module) console.log(buildFixture(process.argv[2]));
