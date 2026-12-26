'use strict';
// The plugin end to end: the real hook script, fed payloads shaped like the
// ones Claude Code sent in a real probe session, on a throwaway repository;
// then `doomdiff session` reads what it recorded.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write, snapshotGitDir } = require('./fixture');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'src', 'plugin', 'hook.js');
const BIN = path.join(ROOT, 'bin.js');
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); cleanup.push(d); return d; };

// Run a hook exactly as hooks/hooks.json declares it: command + args, with
// ${CLAUDE_PLUGIN_ROOT} substituted, no shell, CLAUDE_PLUGIN_* exported.
const HOOKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
function launch(data, payload, env = process.env) {
  const h = HOOKS[payload.hook_event_name][0].hooks[0];
  const args = h.args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', ROOT));
  return spawnSync(h.command, args, { input: JSON.stringify(payload), encoding: 'utf8', cwd: payload.cwd || os.tmpdir(), env: { ...env, CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: ROOT } });
}
function hook(data, payload) {
  const r = launch(data, payload);
  assert.strictEqual(r.status, 0, `hook must always exit 0: ${r.stderr}`);
  assert.strictEqual(r.stderr, '', 'hook must never show an error');
  if (payload.hook_event_name !== 'Stop') assert.strictEqual(r.stdout, '', 'only Stop may print');
  return r.stdout;
}
const said = (out) => (out ? JSON.parse(out) : null);
const session = (cwd, data, args = []) => spawnSync(process.execPath, [BIN, 'session', '--data', data, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

function repo() {
  const d = tmp('doomdiff-sess-');
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '^18.2.0' } }, null, 2));
  write(d, 'src/lib/parse.ts', 'export const parse = (s: string) => s.split(",");\n');
  write(d, 'src/app/page.tsx', "import { parse } from '../lib/parse';\nexport default () => parse('a,b');\n");
  write(d, 'src/components/orders.tsx', 'export const Orders = () => null;\n');
  write(d, 'public/.gitkeep', '');
  g('add', '-A');
  g('commit', '-qm', 'base');
  g('gc', '-q'); // packed, with the empty blob: the freshening trap
  return d;
}

function fivePrompts(d, data) {
  const sid = 'aaaa1111-2222-3333-4444-555566667777';
  const base = { session_id: sid, transcript_path: 'x', cwd: d, permission_mode: 'default' };
  const ups = (id, prompt) => hook(data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: id, prompt });
  const stop = (id, bg = []) => hook(data, { ...base, hook_event_name: 'Stop', prompt_id: id, stop_hook_active: false, last_assistant_message: '…', background_tasks: bg, session_crons: [] });
  hook(data, { ...base, hook_event_name: 'SessionStart', source: 'startup' });
  const lines = {};

  ups('p1', 'add a loading spinner to the orders page');
  write(d, 'src/components/spinner.tsx', 'export const Spinner = () => null;\n');
  write(d, 'src/components/orders.tsx', "import { Spinner } from './spinner';\nexport const Orders = () => Spinner;\n");
  lines.p1 = stop('p1');

  ups('p2', 'make the spinner use the accent colour');
  write(d, 'src/components/spinner.tsx', 'export const Spinner = () => "accent";\n');
  lines.p2 = stop('p2');

  ups('p3', 'fix the flicker when the plan loads');
  fs.rmSync(path.join(d, 'src/lib/parse.ts'));
  write(d, 'src/lib/use-plan.ts', 'export const usePlan = () => null;\n');
  write(d, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '^18.2.0', swr: '^2.2.5' } }, null, 2));
  lines.p3 = stop('p3', [{ id: 'a91c04e7deadbeef', type: 'subagent', status: 'running', description: 'Update plan loading tests', agent_type: 'Explore' }]);

  // The background agent keeps working after prompt 3 ended.
  write(d, 'src/lib/use-plan.test.ts', "import { usePlan } from './use-plan';\n");

  ups('p4', '<agent-message from="a91c04e7deadbeef">\n[Subagent hand-back] The text below is the final report…');
  lines.p4 = stop('p4');
  ups('p4b', 'what does page.tsx do?');
  lines.p4b = stop('p4b'); // a question: no files changed

  ups('p5', `add a test for the spinner ${'x'.repeat(600)}`);
  write(d, 'src/components/spinner.test.tsx', "import { Spinner } from './spinner';\n");
  // no Stop: interrupted
  // A subagent's own events are ignored.
  lines.sub = hook(data, { ...base, hook_event_name: 'Stop', prompt_id: 'p5', agent_id: 'sub1', agent_type: 'Explore', background_tasks: [] });
  return lines;
}

test('five prompts, the third went wrong: per-prompt report, .git untouched', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const before = snapshotGitDir(d);
  const said5 = fivePrompts(d, data);
  // Inline: one headline line under the answer for the prompt that went wrong,
  // nothing for clean prompts. Claude Code prefixes it with "Stop says: ".
  assert.strictEqual(said5.p1, '');
  assert.strictEqual(said5.p2, '');
  assert.deepStrictEqual(said(said5.p3), { systemMessage: 'doomdiff: 1 import dangling · 1 quiet addition · 1 background agent running (a91c04e7)' });
  assert.strictEqual(said5.p4, '', 'the deletion belongs to prompt 3; prompt 4 only added a test');
  assert.strictEqual(said5.sub, '', 'subagent events say nothing');
  assert.strictEqual(said5.p4b, '', 'a prompt that changed nothing says nothing');
  const ev = fs.readFileSync(path.join(data, 'sessions', fivePromptsId, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepStrictEqual(ev.filter((e) => e.event === 'Stop').map((e) => e.unchanged), [false, false, false, false, true], 'the early exit fires only on the unchanged prompt');
  const r = session(d, data);
  assert.strictEqual(snapshotGitDir(d), before, 'hooks and report must not write to .git');
  assert.strictEqual(r.status, 1, r.stderr || r.stdout);
  const out = r.stdout;
  const blocks = out.split('\n\n');
  const blk = (label) => blocks.find((b) => b.startsWith(label)) || assert.fail(`no block ${label}\n${out}`);

  assert.match(out, /^doomdiff {8}6 prompts · 1 import dangling \(prompt 3\) · 1 quiet addition \(prompt 3\)/m);
  assert.match(blk('session'), /each prompt's changes run from the end of the previous prompt/);

  const p1 = blk('prompt 1 ');
  assert.match(p1, /"add a loading spinner to the orders page"/);
  assert.match(p1, /since the session started/);
  assert.match(p1, /2 files {2}\+3 −1/);
  assert.match(p1, /src\/components\/spinner\.tsx\s+added/);

  const p2 = blk('prompt 2 ');
  assert.match(p2, /since prompt 1 ended/);
  assert.match(p2, /1 file {2}\+1 −1/);

  const p3 = blk('prompt 3 ');
  assert.match(p3, /still imported {2}src\/lib\/parse\.ts {2}deleted here, imported now {2}\[dangling reference\]/);
  assert.match(p3, /\(dependencies\) {2}\[silent dependency\]/);
  assert.match(p3, /← src\/app\/page\.tsx:1 {2}'\.\.\/lib\/parse'/);
  assert.match(p3, /dependency added\s+swr \^2\.2\.5 {2}\(dependencies\)/);
  assert.match(p3, /a background agent was still running when this prompt ended:/);
  assert.match(p3, /a91c04e7 "Update plan loading tests" \(Explore\)/);
  assert.match(p3, /these changes may include its work/);
  assert.ok(!/use-plan\.test\.ts/.test(p3), 'the agent wrote that after prompt 3 ended');

  const p4 = blk('prompt 4 ');
  assert.match(p4, /"<agent-message from="a91c04e7deadbeef"> \[Subagent hand-back\]/, 'shown as its text; the reader decides');
  assert.match(p4, /a background agent was running during this time:/);
  assert.match(p4, /src\/lib\/use-plan\.test\.ts\s+added/);

  const p5 = blk('prompt 6 ');
  assert.match(p5, /prompt text kept to its first 500 of 627 characters/);
  assert.match(p5, /ended, unknown how \(or still running\): no Stop event yet/);
  assert.match(p5, /since prompt 5 ended .*up to this report/);
  assert.match(blk('prompt 5 '), /"what does page\.tsx do\?"[\s\S]*no files changed/);
  assert.match(p5, /src\/components\/spinner\.test\.tsx\s+added/);

  // Stored prompt text is truncated on disk too.
  const log = fs.readFileSync(path.join(data, 'sessions', fivePromptsId, 'events.jsonl'), 'utf8');
  assert.ok(!log.includes('x'.repeat(501)));
  assert.ok(!log.includes('"agent_id"'), 'subagent events are not recorded');
});
const fivePromptsId = 'aaaa1111-2222-3333-4444-555566667777';

test('a prompt with no Stop before another prompt: both shown over one change list, said why', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const base = { session_id: 's2', cwd: d };
  hook(data, { ...base, hook_event_name: 'SessionStart', source: 'startup' });
  hook(data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'a', prompt: 'first' });
  write(d, 'src/a.ts', 'export const a = 1;\n');
  hook(data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'b', prompt: 'second' });
  write(d, 'src/b.ts', 'export const b = 1;\n');
  hook(data, { ...base, hook_event_name: 'Stop', prompt_id: 'b', background_tasks: [] });
  const out = session(d, data).stdout;
  assert.match(out, /prompt 1 {8}\d\d:\d\d {2}"first"\n {16}ended, unknown how: no Stop event \(interrupted, failed, or Claude Code closed\)\n {16}no snapshot after it: its changes are counted with prompt 2/);
  assert.match(out, /prompt 2 [\s\S]*changes below cover prompts 1, 2[\s\S]*src\/a\.ts[\s\S]*src\/b\.ts/);
  assert.match(out, /1 prompt ended, unknown how/);
});

test('nothing recorded is not a clean session', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const r = session(d, data);
  assert.strictEqual(r.status, 2);
  assert.match(r.stdout, /no session recorded for this repository/);
  assert.match(r.stdout, /This is not a clean session: nothing was recorded at all\./);
  assert.match(r.stdout, /node --version/);
});

test('hook never fails the session: bad input, no data folder, outside a repo', () => {
  const data = tmp('doomdiff-data-');
  for (const input of ['not json', '', '{}']) {
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
    assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout, '');
  }
  const noData = { ...process.env }; delete noData.CLAUDE_PLUGIN_DATA;
  const r = spawnSync(process.execPath, [HOOK], { input: '{"hook_event_name":"Stop","session_id":"x"}', encoding: 'utf8', env: noData });
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout, '');
  const outside = tmp('doomdiff-norepo-');
  hook(data, { session_id: 'x', cwd: outside, hook_event_name: 'Stop', prompt_id: 'p', background_tasks: [] });
  const log = fs.readFileSync(path.join(data, 'sessions', 'x', 'events.jsonl'), 'utf8');
  assert.match(log, /"not_a_repo":true/);
});

test('session start sweeps sessions untouched for 14 days', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const old = path.join(data, 'sessions', 'old');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'events.jsonl'), '{}\n');
  const t = new Date(Date.now() - 15 * 864e5);
  fs.utimesSync(path.join(old, 'events.jsonl'), t, t);
  hook(data, { session_id: 'new', cwd: d, hook_event_name: 'SessionStart', source: 'startup' });
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(path.join(data, 'sessions', 'new')));
});

test('node genuinely missing: silent, exit 0, and doomdiff session says so', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const sep = path.delimiter;
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const noNodePath = (process.env.PATH || process.env.Path || '').split(sep).filter((p) => p && !fs.existsSync(path.join(p, exe))).join(sep);
  const env = { ...process.env, PATH: noNodePath, Path: noNodePath };
  assert.notStrictEqual(spawnSync('node', ['--version'], { env }).status, 0, 'node must really be unreachable for this test');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const r = launch(data, { session_id: 'n', cwd: d, hook_event_name: ev, prompt_id: 'p', prompt: 'x', background_tasks: [] }, env);
    assert.strictEqual(r.status, 0, `${ev}: must exit 0`);
    assert.strictEqual(r.stdout, '', `${ev}: must print nothing`);
    assert.strictEqual(r.stderr, '', `${ev}: must show no error`);
  }
  assert.ok(fs.existsSync(path.join(data, 'node-missing')));
  const out = session(d, data);
  assert.strictEqual(out.status, 2);
  assert.match(out.stdout, /no snapshots were taken: node was not available/);
  assert.match(out.stdout, /This is not a clean session/);
});

test('the hook reads the answer: a wrong sum or citations, offline, and never stores it', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const say = (message, more = {}) => hook(data, { session_id: 't', cwd: d, hook_event_name: 'Stop', prompt_id: 'p', background_tasks: [], last_assistant_message: message, ...more });
  assert.strictEqual(say('Renamed the helper. 12 tests pass.'), '', 'clean: silent');
  assert.strictEqual(say('12 x 4 = 48 jobs ran.'), '', 'a right sum: silent');
  assert.deepStrictEqual(said(say('We enrolled 128 + 94 = 232 people.')), { systemMessage: 'doomdiff: 1 arithmetic drift: 128 + 94 = 232, should be 222' });
  const two = 'As Smith et al. (2020) and Jones et al. (2021) show.';
  assert.deepStrictEqual(said(say(two)), { systemMessage: 'doomdiff: 2 citations in that answer, not looked up. Run `doomdiff text <file>` to check them.' }, 'the first cited answer teaches');
  assert.strictEqual(say(two), '', 'after that, citations alone are silent');
  assert.deepStrictEqual(said(say(`${two} 2 + 2 = 5.`)), { systemMessage: 'doomdiff: 1 arithmetic drift: 2 + 2 = 5, should be 4 · 2 citations not looked up' }, 'but still named beside something wrong');
  assert.deepStrictEqual(said(say('As Smith et al. (2020) show, 2 + 2 = 5.', { session_id: 'u' })), { systemMessage: 'doomdiff: 1 arithmetic drift: 2 + 2 = 5, should be 4 · 1 citation in that answer, not looked up. Run `doomdiff text <file>` to check it.' }, 'a new session teaches again, on the same line');
  assert.strictEqual(say(two, { session_id: 'u' }), '', 'and that counted as the once');
  assert.deepStrictEqual(said(say('So 2 + 2 = 5.', { cwd: tmp('doomdiff-norepo-') })), { systemMessage: 'doomdiff: 1 arithmetic drift: 2 + 2 = 5, should be 4' }, 'outside a repository too');
  fs.rmSync(path.join(d, 'src/lib/parse.ts'));
  assert.deepStrictEqual(said(say('Removed it. 2 + 2 = 5.')), { systemMessage: 'doomdiff: 1 import dangling · 1 arithmetic drift: 2 + 2 = 5, should be 4' }, 'one line for both');
  const log = fs.readFileSync(path.join(data, 'sessions', 't', 'events.jsonl'), 'utf8');
  assert.ok(!/enrolled|people|Smith|Jones|jobs ran|12 x 4|Renamed/.test(log), 'the answer is not stored');
  const kept = log.trim().split('\n').map((l) => JSON.parse(l)).flatMap((e) => (e.text && e.text.wrong) || []);
  assert.deepStrictEqual(kept[0], { label: 'arithmetic drift', how: 'sum', operands: ['128', '94'], ops: ['+'], stated: '232', correct: '222' }, 'numbers only');
});

test('the hook says once a session that there are files it cannot parse', () => {
  const d = repo();
  write(d, 'tools/gen.py', 'import os\n'); write(d, 'tools/build.sh', 'true\n');
  const data = tmp('doomdiff-data-');
  const fire = (event, sid, more = {}) => hook(data, { session_id: sid, cwd: d, hook_event_name: event, prompt_id: 'p', background_tasks: [], last_assistant_message: 'Done.', ...more });
  const line = '2 files in this repository that doomdiff cannot parse (1 .py, 1 .sh), imports not checked';
  fire('SessionStart', 'a');
  const before = snapshotGitDir(d);
  assert.strictEqual(fire('Stop', 'a'), '', 'a prompt that changed nothing: nothing was checked, nothing to say');
  write(d, 'src/components/orders.tsx', 'export const Orders = () => 1;\n');
  assert.deepStrictEqual(said(fire('Stop', 'a')), { systemMessage: `doomdiff: ${line}` }, 'the first prompt that changes files');
  write(d, 'src/components/orders.tsx', 'export const Orders = () => 2;\n');
  assert.strictEqual(fire('Stop', 'a'), '', 'then not again');
  fs.rmSync(path.join(d, 'src/lib/parse.ts'));
  assert.deepStrictEqual(said(fire('Stop', 'a')), { systemMessage: 'doomdiff: 1 import dangling' }, 'nor beside a finding');
  assert.strictEqual(snapshotGitDir(d), before);

  // A new session: once more, on the same line as everything else.
  write(d, 'src/lib/parse.ts', 'export const parse = 1;\n');
  fire('SessionStart', 'b');
  fs.rmSync(path.join(d, 'src/lib/parse.ts'));
  assert.deepStrictEqual(said(fire('Stop', 'b', { last_assistant_message: 'As Smith et al. (2020) show, 2 + 2 = 5.' })),
    { systemMessage: `doomdiff: 1 import dangling · 1 arithmetic drift: 2 + 2 = 5, should be 4 · ${line} · 1 citation in that answer, not looked up. Run \`doomdiff text <file>\` to check it.` });
});

test('a kind of file that arrives in mid-session is mentioned when it arrives', () => {
  const d = repo();
  const data = tmp('doomdiff-data-');
  const fire = (event) => hook(data, { session_id: 'c', cwd: d, hook_event_name: event, prompt_id: 'p', background_tasks: [], last_assistant_message: 'Done.' });
  fire('SessionStart');
  write(d, 'src/x.ts', 'export {};\n');
  assert.strictEqual(fire('Stop'), '', 'JavaScript and TypeScript only: silent');
  write(d, 'native/x.c', 'int x;\n');
  assert.match(said(fire('Stop')).systemMessage, /^doomdiff: 1 file in this repository that doomdiff cannot parse \(\.c\), imports not checked$/);
  write(d, 'native/x.c', 'int y;\n');
  assert.strictEqual(fire('Stop'), '');
});
