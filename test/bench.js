'use strict';
// Builds a synthetic N-file TS repo with a realistic import graph, simulates a
// session (deletes, renames, edits, untracked files, a dependency), and times
// doomdiff end to end as a fresh process, the way a user runs it.
// Usage: node test/bench.js [files=3000] [runs=5]   (BENCH_TASK="..." adds --task)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write } = require('./fixture');

const N = Number(process.argv[2] || 3000);
const RUNS = Number(process.argv[3] || 5);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-bench-'));
const g = makeGit(dir);
g('init', '-q', '-b', 'main');

const fileName = (i) => `src/m${i % 40}/f${i}.ts`;
write(dir, 'package.json', JSON.stringify({ name: 'bench', dependencies: { react: '^18.2.0' } }, null, 2));
write(dir, 'tsconfig.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }');
let x = 7;
const rnd = (n) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
for (let i = 0; i < N; i++) {
  const lines = ["import React from 'react';"];
  for (let k = 0; k < 4; k++) {
    const j = rnd(N);
    if (j === i) continue;
    lines.push(k % 2 ? `import { v${j} } from '@/m${j % 40}/f${j}';` : `import { v${j} } from '${path.posix.relative(path.posix.dirname(fileName(i)), fileName(j)).replace(/^(?!\.)/, './').replace(/\.ts$/, '')}';`);
  }
  lines.push(`// ${'filler comment '.repeat(5)}`);
  for (let k = 0; k < 30; k++) lines.push(`export const v${i}_${k} = ${k} * 2; // line ${k}`);
  lines.push(`export const v${i} = ${i};`);
  write(dir, fileName(i), lines.join('\n') + '\n');
}
g('add', '-A');
g('commit', '-qm', 'base');
g('checkout', '-qb', 'work');
for (let i = 0; i < 5; i++) fs.rmSync(path.join(dir, fileName(i * 97)));
for (let i = 0; i < 5; i++) g('mv', fileName(1000 + i), fileName(1000 + i).replace('.ts', '-renamed.ts'));
for (let i = 0; i < 20; i++) fs.appendFileSync(path.join(dir, fileName(2000 + i)), 'export const edited = 1;\n');
for (let i = 0; i < 10; i++) write(dir, `src/new/n${i}.ts`, 'export const n = 1;\n');
write(dir, 'package.json', JSON.stringify({ name: 'bench', dependencies: { react: '^18.2.0', zod: '^3.23.8' } }, null, 2));

const BIN = path.join(__dirname, '..', 'bin.js');
const walls = [];
let last;
for (let r = 0; r < RUNS; r++) {
  const t = process.hrtime.bigint();
  last = spawnSync(process.execPath, [BIN, '--since', 'main', '--timing', ...(process.env.BENCH_TASK ? ['--task', process.env.BENCH_TASK] : [])], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  walls.push(Number(process.hrtime.bigint() - t) / 1e6);
}
const imported = (last.stdout.match(/←/g) || []).length;
console.log(`repo: ${N} source files, ${dir}`);
console.log(`exit ${last.status}; ${imported} still-imported lines in the report`);
console.log(`last run: ${last.stderr.trim()}`);
console.log(`wall clock per run (fresh node process): ${walls.map((w) => w.toFixed(0)).join(', ')} ms; median ${walls.slice().sort((a, b) => a - b)[Math.floor(RUNS / 2)].toFixed(0)} ms`);
if (!process.argv.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
