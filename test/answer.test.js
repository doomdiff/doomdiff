'use strict';
// A real answer from a real Claude Code session, copied from its transcript
// (test/recorded/answer-2026-12-26.md). doomdiff once missed its wrong total and
// counted one of its two citations. Then: what the session report says about answers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeGit, write } = require('./fixture');
const { extract } = require('../src/text/extract');
const { checkNumbers } = require('../src/text/numbers');
const { inlineText } = require('../src/text/report');
const { showFigures } = require('../src/text/numbers');

const ROOT = path.join(__dirname, '..');
const ANSWER = fs.readFileSync(path.join(__dirname, 'recorded', 'answer-2026-12-26.md'), 'utf8');
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); cleanup.push(d); return d; };

test('the real answer: the total stated in words is wrong, and is reported', () => {
  const { findings } = checkNumbers(extract(ANSWER));
  assert.deepStrictEqual(findings.map((f) => [f.label, f.line, f.stated, f.correct]), [['arithmetic drift', 1, '10', '9']]);
  assert.match(findings[0].quote, /^The base takes 3 git calls, the diff takes 4, and scope adds 2, for a total of 10$/);
});

test('the real answer: a correct restatement nearby does not hide the wrong one', () => {
  const r = checkNumbers(extract(ANSWER));
  assert.ok(r.checked.some((c) => c.quote === '3 + 4 + 2 is 9'), 'the correction is read too');
  assert.strictEqual(r.findings.length, 1);
});

test('the real answer: two citations, both read, with their titles', () => {
  const cites = extract(ANSWER).items.filter((i) => i.kind === 'citation');
  assert.deepStrictEqual(cites.map((c) => [c.authors.split(',')[0], c.year, c.title]), [
    ['Salis', 2021, 'PyCG: Practical Call Graph Generation in Python'],
    ['Koishybayev', 2020, 'Mininode: Reducing the Attack Surface of Node.js Applications']]);
  assert.strictEqual(inlineText(ANSWER).citations, 2);
});

// --- the hook and the session report ---
function hook(data, payload) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src/plugin/hook.js')], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
  assert.deepStrictEqual([r.status, r.stderr], [0, '']);
  return r.stdout ? JSON.parse(r.stdout).systemMessage : '';
}

test('the session report carries what the answer check found, per prompt and in the headline', () => {
  const d = tmp('doomdiff-answer-'); const data = tmp('doomdiff-data-');
  const g = makeGit(d);
  g('init', '-q', '-b', 'main');
  write(d, 'src/util.js', 'module.exports = 1;\n'); write(d, 'src/app.js', "const u = require('./util');\n");
  g('add', '-A'); g('commit', '-qm', 'base');
  const base = { session_id: 's', cwd: d, background_tasks: [] };
  const prompt = (id, text, answer, act = () => {}) => {
    hook(data, { ...base, hook_event_name: 'UserPromptSubmit', prompt_id: id, prompt: text }); act();
    return hook(data, { ...base, hook_event_name: 'Stop', prompt_id: id, last_assistant_message: answer });
  };
  const session = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin.js'), 'session', '--data', data, ...args], { cwd: d, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  hook(data, { ...base, hook_event_name: 'SessionStart' });
  prompt('p1', 'what is this?', 'A small app.');
  assert.strictEqual(session().status, 0, 'nothing found yet');
  assert.strictEqual(prompt('p2', 'a sum and two papers', ANSWER),
    'doomdiff: 1 arithmetic drift: 3 + 4 + 2 = 10, should be 9 · 2 citations in that answer, not looked up. Run `doomdiff text <file>` to check them.');
  const answerOnly = session();
  assert.strictEqual(answerOnly.status, 1, 'a wrong figure is a finding');
  assert.match(answerOnly.stdout, /^doomdiff {8}2 prompts · 1 wrong figure \(prompt 2\) · 2 citations not looked up \(prompt 2\)$/m);
  prompt('p3', 'delete util', 'Done.', () => fs.rmSync(path.join(d, 'src/util.js')));
  const r = session();
  assert.match(r.stdout, /^doomdiff {8}3 prompts · 1 import dangling \(prompt 3\) · 1 wrong figure \(prompt 2\) · 2 citations not looked up \(prompt 2\)$/m);
  const p2 = r.stdout.slice(r.stdout.indexOf('prompt 2 '), r.stdout.indexOf('prompt 3 '));
  assert.match(p2, /wrong figure {4}arithmetic drift: 3 \+ 4 \+ 2 = 10, should be 9 {2}\[in the answer\]/);
  assert.match(p2, /citations {7}2 in the answer, not looked up/);
  assert.match(p2, /no files changed/);
  assert.deepStrictEqual(JSON.parse(session('--json').stdout).prompts.map((p) => p.answer && [p.answer.findings, p.answer.citations]), [null, [1, 2], null]);
  // Only numbers are kept, none of the answer's wording.
  assert.ok(!/git calls|base takes|scope|for a total|Salis|PyCG|Koishybayev/.test(fs.readFileSync(path.join(data, 'sessions', 's', 'events.jsonl'), 'utf8')));
});

const verdict = (text) => { const e = extract(text); const r = checkNumbers(e); return r.findings.length ? 'wrong' : r.checked.length ? 'ok' : e.skipped.some((s) => /^states a total/.test(s.what)) || r.notChecked.some((n) => !/no calculation/.test(n.reason)) ? 'unsure' : 'nothing'; };

test('totals in words: accused only when nothing else could explain the total', () => {
  const cases = {
    wrong: ['Lunch was $12.50 and dinner $30, for a total of $45.', '12 unit tests, 5 integration tests and 3 smoke tests, for a total of 21 tests.', 'Costs were 10, 20 and 30, totalling 65.', '3 + 4 + 2 is 10'],
    ok: ['Lunch was $12.50 and dinner $30, for a total of $42.50.', '3 files in src, 4 in test and 2 in docs, for a total of 9.', '3 + 4 is 7'],
    unsure: ['We ran 3 models, 4 datasets and 2 seeds, for a total of 24 runs.', 'We tested 3 models on 4 datasets, for a total of 12 runs.', '5 teams of 4 and 2 teams of 3, for a total of 26 people.',
      'The base takes 3 git calls. The diff takes 4 and scope adds 2, for a total of 9.', 'The base takes 3, the diff takes 4, and the scope adds two, for a total of 9.', 'Beyond the base, the diff takes 4 and scope adds 2, for a total of 9.',
      'We changed 12 files, 3 new, 4 renamed and 5 edited, for a total of 12.', 'There are 40 rows, the import added 12, and 5 were removed, for a total of 47.', '$1.2 million in March and $0.3 million in April, for a total of $1.6 million.',
      'The first takes 3 calls, the second 4, for a total of 10 including 3 retries.', 'It uses `2 workers`, 4 threads and 1 timer, for a total of 7.', 'In 2021 we had 40 users, in 2022 60, for a total of 100.'],
    nothing: ['for a total of 10 files', 'a 2 x 4 is 10 feet long', 'x + 3 + 4 is 9', '2 + 3 is 5 percent more'],
  };
  for (const [want, texts] of Object.entries(cases)) for (const t of texts) assert.strictEqual(verdict(t), want, t);
});

test('citations are counted once each, however they are written', () => {
  const n = (t) => (inlineText(t) || { citations: 0 }).citations;
  assert.strictEqual(n('Smith et al. (2020), arXiv:2103.00587, show it.'), 1, 'an id beside its citation');
  assert.strictEqual(n('Smith et al. (2020) show it.\n\nSee also arXiv:2103.00587.'), 2, 'an id of its own');
  assert.strictEqual(n('Smith et al. (2020) agree.\n\n1. Smith, J., & Lee, A. (2020). "Some Title Here." *ICSE*.\n2. Roe, B. (2019). Another title. *RAID*.'), 2, 'in-text citations repeat the list');
  for (const t of ['Smith, J. (2020) showed that it works well in practice.', 'Copyright Paul A. Bristow 2006. All rights reserved here.']) {
    assert.ok(!extract(t).items.some((i) => i.evidence === 'full reference'), t);
  }
});

test('what the hook stores holds no wording from the answer, for every kind of wrong figure', () => {
  const cases = {
    'Zebra takes 3 quokka calls, wombat takes 4, and lemur adds 2, for a total of 10.': '3 + 4 + 2 = 10, should be 9',
    '12 zebras x 12 = 142 zebras': '12 × 12 = 142, should be 144',
    '5 km + 300 m = 305 km': '5 km + 300 m = 305 km, should be 5.3 km',
    '15% of 200 quokkas = 40 quokkas': '15% of 200 = 40, should be 30',
    '120 of 300 wombats (45%)': '120 of 300 = 45%, should be 40%',
    'Zebra sales went from 80 quokkas in 2023 to 100 quokkas in 2024, a 20% increase': '80 → 100, 20%, should be 25% increase',
    '110 kg of zebra feed at $33/kg = $3,000': '110 kg × $33 = $3,000, should be $3,630',
    'ISBN 978-0-262-03384-7': '9780262033847, check digit 7, should be check digit 8 for 978026203384',
    '| Zebra | Quokkas |\n|---|---|\n| wombat | 10 |\n| lemur | 20 |\n| Total | 35 |': '10 + 20 = 35, should be 30',
    '| Zebra | Hours |\n|---|---|\n| wombat | 50 |\n| lemur | 49 |\n| okapi | 49 |\n| Mean | 48 |': 'mean of 50, 49, 49 = 48, should be about 49.3',
  };
  for (const [text, shown] of Object.entries(cases)) {
    const said = inlineText(text);
    assert.ok(said && said.figures.length === 1, text);
    assert.strictEqual(showFigures(said.figures[0]), shown, text);
    assert.ok(said.wrong.endsWith(shown), 'the hook shows the same thing');
    assert.ok(!/zebra|quokka|wombat|lemur|okapi|sales|feed|calls|20(?:23|24)\b/i.test(JSON.stringify(said.figures)), `${text}: ${JSON.stringify(said.figures)}`);
  }
});
