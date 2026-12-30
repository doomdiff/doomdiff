'use strict';
// plugin.json declares that the hooks reach no hosts. In a partial clone git would
// fetch missing objects from the remote by itself, so this runs all three hooks in one
// and reads git's own trace for any attempt to contact the remote.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write } = require('./fixture');

const ROOT = path.join(__dirname, '..');
// Making a partial clone fetches; that is this test's doing, not doomdiff's, so
// test/offline.js is not told about it.
const OUTSIDE = { ...process.env };
delete OUTSIDE.GIT_TRACE2_EVENT;
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-net-')); cleanup.push(d); return d; };

test('no hook contacts the remote, even in a partial clone, and the snapshots still work', () => {
  const src = tmp();
  const g = makeGit(src);
  g('init', '-q', '-b', 'main');
  g('config', 'uploadpack.allowFilter', 'true'); g('config', 'uploadpack.allowAnySHA1InWant', 'true');
  write(src, 'package.json', '{"name":"x"}\n');
  write(src, 'src/a.ts', "import './b';\n");
  write(src, 'src/b.ts', 'export const b = 1;\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  const clone = path.join(tmp(), 'clone');
  const made = spawnSync('git', ['clone', '-q', '--filter=blob:none', '-c', 'core.autocrlf=true', `file://${path.sep === '\\' ? '/' : ''}${src.replace(/\\/g, '/')}`, clone], { encoding: 'utf8', env: OUTSIDE });
  assert.strictEqual(made.status, 0, made.stderr);

  const data = tmp();
  const trace = path.join(tmp(), 'trace');
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: data, GIT_TRACE: trace };
  delete env.GIT_NO_LAZY_FETCH; delete env.GIT_ALLOW_PROTOCOL;
  const fire = (event) => {
    const input = JSON.stringify({ session_id: 's', cwd: clone, hook_event_name: event, prompt_id: 'p', prompt: 'x', background_tasks: [], last_assistant_message: 'See https://example.com and 10.1000/xyz.' });
    return spawnSync(process.execPath, [path.join(ROOT, 'src', 'plugin', 'hook.js')], { cwd: clone, encoding: 'utf8', input, env }).stdout;
  };
  fire('SessionStart');
  fire('UserPromptSubmit');
  write(clone, 'package.json', '{"name":"x","dependencies":{"z":"1"}}\r\n');
  fs.rmSync(path.join(clone, 'src/b.ts'));
  assert.match(fire('Stop'), /1 import dangling · 1 quiet addition/);

  const log = fs.readFileSync(trace, 'utf8');
  assert.match(log, /write-tree/, 'the trace covers the git the hook starts');
  assert.deepStrictEqual(log.split('\n').filter((l) => /\bfetch origin\b|upload-pack|git-remote/.test(l)), []);
  const events = fs.readFileSync(path.join(data, 'sessions', 's', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(events.filter((e) => e.error || e.failed), []);
});

test('no file the hooks load can use the network: only the citation lookups can, and the hooks never call them', () => {
  // Run the hook's own answer check with fetch replaced; any call would be recorded.
  const script = `let n = 0; globalThis.fetch = () => { n++; throw new Error('network'); };
    const r = require('./src/text/report').inlineText('128 + 94 = 232. See https://example.com, doi:10.1000/xyz and arXiv:2101.00001.');
    setTimeout(() => console.log(JSON.stringify({ n, citations: r.citations })), 200);`;
  const r = JSON.parse(spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' }).stdout);
  assert.strictEqual(r.n, 0);
  assert.ok(r.citations >= 2, 'it saw the citations and still looked nothing up');
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.deepStrictEqual(plugin.network, { hosts: [] });
});

test('plain doomdiff in a partial clone with no network: an error and exit 2, not a report that looks clean', () => {
  const src = tmp();
  const g = makeGit(src);
  g('init', '-q', '-b', 'main');
  g('config', 'uploadpack.allowFilter', 'true'); g('config', 'uploadpack.allowAnySHA1InWant', 'true');
  write(src, 'src/a.ts', 'export const a = 1;\n'); g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'work'); write(src, 'src/a.ts', 'export const a = 2;\n'); g('add', '-A'); g('commit', '-qm', 'edit');
  const clone = path.join(tmp(), 'clone');
  const made = spawnSync('git', ['clone', '-q', '-b', 'work', '--filter=blob:none', `file://${path.sep === '\\' ? '/' : ''}${src.replace(/\\/g, '/')}`, clone], { encoding: 'utf8', env: OUTSIDE });
  assert.strictEqual(made.status, 0, made.stderr);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin.js'), '--since', 'origin/main'], { cwd: clone, encoding: 'utf8', env: { ...OUTSIDE, GIT_ALLOW_PROTOCOL: 'none' } });
  assert.deepStrictEqual([r.status, r.stdout], [2, '']);
  assert.match(r.stderr, /^doomdiff: git diff failed: /);
});
