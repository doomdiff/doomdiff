'use strict';
// When doomdiff itself breaks: the CLI says so in one line and exits 2, and the hook
// shows nothing, exits 0 and logs why. Each test breaks a throwaway copy.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write } = require('./fixture');

const ROOT = path.join(__dirname, '..');
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); cleanup.push(d); return d; };

function copy(breakIt = () => {}) {
  const d = tmp('doomdiff-copy-');
  for (const f of ['bin.js', 'package.json', 'src', 'hooks', '.claude-plugin']) fs.cpSync(path.join(ROOT, f), path.join(d, f), { recursive: true });
  breakIt(d);
  return d;
}
function repo() {
  const d = tmp('doomdiff-crash-');
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'package.json', '{ "name": "app" }\n'); write(d, 'a.ts', 'export const a = 1;\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  return d;
}
const bin = (root, cwd, args = [], env = {}) => spawnSync(process.execPath, [path.join(root, 'bin.js'), ...args], { cwd, input: '', encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } });

test('a missing module: one line and exit 2, for every command, not a crash that looks like findings', () => {
  const d = repo();
  const broken = copy((c) => fs.rmSync(path.join(c, 'src/errors.js')));
  for (const args of [[], ['--json'], ['text', '-'], ['session'], ['--version']]) {
    const r = bin(broken, d, args);
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [2, '', "doomdiff: Cannot find module './src/errors'\n"], args.join(' '));
  }
  const debug = bin(broken, d, [], { DOOMDIFF_DEBUG: '1' });
  assert.strictEqual(debug.status, 2);
  assert.match(debug.stderr, /^doomdiff: Cannot find module '\.\/src\/errors'\n[\s\S]*\n {4}at /, 'the stack, only when asked for');
});

test('an error in the middle of a run, thrown late or in a callback, is also one line and exit 2', () => {
  const d = repo();
  for (const code of ["throw new TypeError('boom\\nsecond line');", "setTimeout(() => { throw new Error('boom'); }, 1);", "Promise.reject(new Error('boom'));"]) {
    const broken = copy((c) => { const f = path.join(c, 'src/run.js'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('async function analyse({ cwd, since, task = null }) {\n', (m) => `${m}  ${code}\n`)); });
    const r = bin(broken, d);
    assert.deepStrictEqual([r.status, r.stderr], [2, 'doomdiff: boom\n'], code);
  }
  assert.strictEqual(bin(copy(), d).status, 0, 'an unbroken copy works');
});

// Straight to node, without the launcher that throws stderr away: the script itself must be quiet.
function hook(root, data, payload) {
  const r = spawnSync(process.execPath, [path.join(root, 'src/plugin/hook.js')], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stderr, '', 'never a stack trace');
  return r.stdout;
}
const events = (data, sid) => fs.readFileSync(path.join(data, 'sessions', sid, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a Stop hook whose check throws: silent, exit 0, and the reason is in the log and the session report', () => {
  const d = repo(); const data = tmp('doomdiff-data-');
  const broken = copy((c) => { const f = path.join(c, 'src/session.js'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('async function segmentChecks(repo, env, fromTree, toTree) {\n', (m) => `${m}  if (process.env.CLAUDE_PLUGIN_DATA) throw new Error('boom in the check');\n`)); });
  const base = { session_id: 's', cwd: d, background_tasks: [], last_assistant_message: 'Done.' };
  hook(broken, data, { ...base, hook_event_name: 'SessionStart' });
  hook(broken, data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: 'edit a' });
  write(d, 'a.ts', 'export const a = 2;\n');
  assert.strictEqual(hook(broken, data, { ...base, hook_event_name: 'Stop', prompt_id: 'p1' }), '');
  const last = events(data, 's').pop();
  assert.deepStrictEqual([last.event, last.failed, last.error, last.prompt_id], ['StopFailed', 'check', 'boom in the check', 'p1']);
  const report = bin(ROOT, d, ['session', '--data', data]).stdout;
  assert.match(report, /the check at the end of prompt 1 failed, so no line was shown for it: boom in the check/);
  // The answer has its own check, which did not fail.
  write(d, 'a.ts', 'export const a = 3;\n');
  assert.match(hook(broken, data, { ...base, hook_event_name: 'Stop', prompt_id: 'p2', last_assistant_message: 'So 2 + 2 = 5.' }), /1 arithmetic drift: 2 \+ 2 = 5, should be 4/);
});

test('a Stop hook that cannot even load: silent, exit 0, and logged', () => {
  const d = repo(); const data = tmp('doomdiff-data-');
  const base = { session_id: 's', cwd: d, background_tasks: [], last_assistant_message: 'Done.' };
  hook(ROOT, data, { ...base, hook_event_name: 'SessionStart' });
  hook(ROOT, data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: 'delete src/errors.js' });
  const broken = copy((c) => fs.rmSync(path.join(c, 'src/errors.js')));
  assert.strictEqual(hook(broken, data, { ...base, hook_event_name: 'Stop', prompt_id: 'p1' }), '');
  const last = events(data, 's').pop();
  assert.deepStrictEqual([last.event, last.failed, last.error], ['Stop', 'hook', "Cannot find module './errors'"]);
  assert.match(bin(ROOT, d, ['session', '--data', data]).stdout, /no snapshot at the end of prompt 1 \(Cannot find module '\.\/errors'\)/, 'not "ended, unknown how"');
});

// The fields Claude Code sends on Stop, as recorded in a real session.
const STOP = { session_id: 'q', transcript_path: 'x', cwd: null, prompt_id: 'p1', permission_mode: 'default', effort: { level: 'medium' }, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: null, background_tasks: [], session_crons: [] };

test('a question that changes no files: the answer is still checked', () => {
  const d = repo(); const data = tmp('doomdiff-data-');
  const ask = (message, id) => hook(ROOT, data, { ...STOP, cwd: d, prompt_id: id, last_assistant_message: message });
  hook(ROOT, data, { ...STOP, cwd: d, hook_event_name: 'SessionStart' });
  assert.deepStrictEqual(JSON.parse(ask('A run makes **3 + 4 + 2 = 10** git calls.', 'p1')), { systemMessage: 'doomdiff: 1 arithmetic drift: 3 + 4 + 2 = 10, should be 9' });
  // The shape Claude really used to cite two papers, which was once missed.
  const cited = 'Two places to start: Koishybayev and Kapravelos, "Mininode: Reducing the Attack Surface of Node.js Applications" (RAID 2020), and Feldthaus, Schäfer, Sridharan, Dolby and Tip, "Efficient Construction of Approximate Call Graphs for JavaScript IDE Services" (ICSE 2013).';
  assert.deepStrictEqual(JSON.parse(ask(cited, 'p2')), { systemMessage: 'doomdiff: 2 citations in that answer, not looked up. Run `doomdiff text <file>` to check them.' });
  const stops = events(data, 'q').filter((e) => e.event === 'Stop');
  assert.deepStrictEqual(stops.map((e) => e.unchanged), [true, true], 'nothing changed on disk');
  assert.deepStrictEqual(stops.map((e) => [e.text.findings, e.text.citations]), [[1, 0], [0, 2]]);
});
