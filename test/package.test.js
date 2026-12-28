'use strict';
// What `npm pack` would ship. Runs `npm pack --dry-run`: nothing is written or
// published.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

test('the package ships the CLI, the plugin, README and LICENSE, and nothing else', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.strictEqual(r.status, 0, r.stderr);
  const files = JSON.parse(r.stdout)[0].files.map((f) => f.path.replace(/\\/g, '/'));
  for (const must of ['bin.js', 'package.json', 'README.md', 'LICENSE', 'src/run.js', 'src/plugin/hook.js', 'src/session.js', 'src/text/report.js', 'src/text/citations.js', 'hooks/hooks.json', '.claude-plugin/plugin.json', '.claude-plugin/icon.png']) {
    assert.ok(files.includes(must), `missing from the package: ${must}`);
  }
  for (const f of files) assert.ok(/^(bin\.js|package\.json|README\.md|LICENSE|src\/|hooks\/|\.claude-plugin\/)/.test(f), `should not ship: ${f}`);

  assert.ok(!files.includes('.claude-plugin/marketplace.json'), 'only the GitHub repository needs it');

  // A CR anywhere breaks the shebang on macOS/Linux ("env: node\r") and makes
  // the plugin's shell alias fail. .gitattributes forces LF on checkout.
  for (const f of files) if (!f.endsWith('.png')) assert.ok(!fs.readFileSync(path.join(ROOT, f)).includes(0x0d), `CR in ${f}`);
  assert.ok(fs.readFileSync(path.join(ROOT, 'bin.js'), 'utf8').startsWith('#!/usr/bin/env node\n'));
});

test('package.json, plugin manifest and --version agree', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.strictEqual(pkg.name, 'doomdiff');
  assert.strictEqual(pkg.license, 'MIT');
  assert.deepStrictEqual(pkg.bin, { doomdiff: 'bin.js' });
  assert.ok(!pkg.dependencies, 'no runtime dependencies');
  assert.strictEqual(plugin.version, pkg.version);
  assert.ok(fs.existsSync(path.join(ROOT, plugin.icon)), 'the icon is where plugin.json says');
  // One version, in plugin.json: it decides when installed copies update.
  const market = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.deepStrictEqual(market.plugins.map((x) => [x.name, x.source, x.version]), [[plugin.name, './', undefined]]);
  const v = spawnSync(process.execPath, [path.join(ROOT, 'bin.js'), '--version'], { encoding: 'utf8' });
  assert.strictEqual(v.stdout.trim(), pkg.version);
});
