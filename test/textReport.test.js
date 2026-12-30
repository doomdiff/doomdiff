'use strict';
// `doomdiff text` as a command, offline, and the report it prints.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkText, renderReport } = require('../src/text/report');

const ROOT = path.join(__dirname, '..');
const RECORDED = JSON.parse(fs.readFileSync(path.join(__dirname, 'recorded', 'citations.json'), 'utf8'));
const run = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'bin.js'), 'text', ...args], { cwd: ROOT, encoding: 'utf8', input, env: { ...process.env, NO_COLOR: '1' } });
const recorded = async (url) => { const r = RECORDED[url]; if (!r) throw new Error(`no recording for ${url}`); return new Response(r.body, { status: r.status }); };

test('the three sections, on a real report', async () => {
  const r = await checkText(fs.readFileSync(path.join(__dirname, 'real', 'teacher-burnout.md'), 'utf8'), { fetch: recorded, gaps: {} });
  const out = renderReport(r, { name: 'teacher-burnout.md' });
  assert.match(out, /^doomdiff text {3}teacher-burnout\.md {2}2 wrong · 0 not checked · 7 checked out\n/);
  assert.ok(out.indexOf('\nWRONG') < out.indexOf('\nNOT CHECKED') && out.indexOf('\nNOT CHECKED') < out.indexOf('\nCLEAN'));
  assert.match(out, /arithmetic drift {2}line 47[\s\S]*fabricated citation {2}line 84/);
  assert.match(out, /NOT CHECKED {5}16 figures with no calculation stated, so nothing to recompute {2}\(--verbose to list\)/);
  assert.match(out, /CLEAN {11}7 checked out: 3 calculations, 4 citations and links/);
  assert.strictEqual(renderReport(r, { verbose: true }).match(/sub-Saharan|pupils reported|54 hours/g).length >= 3, true, '--verbose lists the figures');
});

test('NOT CHECKED is printed even when everything is clean, or there is nothing at all', () => {
  for (const text of ['12 x 4 = 48 jobs ran.', 'Nothing here to check.']) {
    const r = run(['-', '--offline'], text);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /\nNOT CHECKED {5}whether the text is true, or its sources say what it claims: never checked\n/);
    assert.match(r.stdout, /\nCLEAN /);
    assert.ok(!r.stdout.includes('WRONG'));
  }
});

test('a result that a rerun could change is announced', async () => {
  const slow = async (url, o) => (/works\?rows=5/.test(url) ? new Promise((_ok, no) => o.signal.addEventListener('abort', () => no(new Error('x')))) : recorded(url));
  const r = await checkText(fs.readFileSync(path.join(__dirname, 'real', 'teacher-burnout.md'), 'utf8'), { fetch: slow, gaps: {}, searchTimeout: 40 });
  const out = renderReport(r);
  assert.match(out, /LOOKUP FAILED {3}2 results could change on a rerun, because a lookup failed or timed out/);
  assert.match(out, /lookup timed out, rerun may resolve this/);
});

test('exit codes, piped text, --json and bad input', () => {
  assert.strictEqual(run(['test/fixtures/fabricated.md', '--offline']).status, 1);
  assert.strictEqual(run(['test/fixtures/clean.md', '--offline']).status, 0);
  assert.strictEqual(run(['--offline'], '2 + 2 = 5').status, 1, 'piped');
  const j = JSON.parse(run(['test/fixtures/fabricated.md', '--offline', '--json']).stdout);
  assert.deepStrictEqual([j.command, j.status, j.wrong[0].label, j.network.offline], ['text', 'findings', 'arithmetic drift', true]);
  for (const [args, says] of [[['nope.md'], /no such file: nope\.md/], [['src'], /is a folder/], [['--nope'], /unknown argument/], [['a.md', 'b.md'], /one file at a time/]]) {
    const r = run(args, '');
    assert.strictEqual(r.status, 2, args.join());
    assert.match(r.stderr, says);
  }
});

test('files saved by Windows PowerShell (UTF-16) are read', () => {
  const f = path.join(os.tmpdir(), `doomdiff-utf16-${process.pid}.md`);
  try {
    fs.writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Café: 128 + 94 = 232', 'utf16le')]));
    const r = run([f, '--offline']);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stdout, /222/);
  } finally { fs.rmSync(f, { force: true }); }
});

// "Crossref was unreachable" and "Crossref has no record of this" are different facts.
test('a failed lookup, an empty answer and an unchecked item are three different things', async () => {
  const json = (o) => new Response(JSON.stringify(o), { status: 200 });
  const text = '## References\n\nBrandt, H. (2019). Adaptive pruning of lattice models. Some Press.\n\nOkoro, T. (2020). A slow title about rivers. Some Press.\n\nSee http://localhost/x.\n';
  const r = await checkText(text, { gaps: {}, searchTimeout: 40, fetch: async (u, o) => (/rivers/.test(u) ? new Promise((_ok, no) => o.signal.addEventListener('abort', () => no(new Error('x')))) : json({ message: { items: [] } })) });
  assert.deepStrictEqual(r.notChecked.map((n) => [n.line, n.lookup]), [[3, 'not found'], [5, 'failed'], [7, undefined]]);
  const out = renderReport(r);
  assert.match(out, /^doomdiff text {3}stdin {2}1 lookup failed · 1 not found · 1 not checked · 0 checked out\n/);
  assert.match(out, /\nLOOKUP FAILED {3}[\s\S]*rivers[\s\S]*\nNOT FOUND {7}[\s\S]*lattice[\s\S]*\nNOT CHECKED {5}/);
});

// A hotel's wifi answers every address with its login page, and a 200. That once made
// "Attention is all you need" a fabricated citation.
test('a login page answering in place of a service is a failed lookup, never a missing paper', async () => {
  const text = 'See arXiv:1706.03762, https://doi.org/10.1038/nature14539, PMID 26017442 and https://www.python.org/about/.\n\n## References\n\nVaswani, A. (2017). Attention is all you need. *Tests*, 30(1), 5–15.\n';
  const { openCache } = require('../src/text/citations');
  const cache = openCache();
  const kept = [];
  const r = await checkText(text, { gaps: {}, cache: { get: cache.get, set: (k) => kept.push(k), save() {} }, fetch: async () => new Response('<html>Please sign in</html>', { status: 200 }) });
  assert.deepStrictEqual([r.wrong, r.clean.citations], [[], 0]);
  assert.deepStrictEqual(r.notChecked.filter((n) => n.lookup === 'failed').length, 5);
  assert.deepStrictEqual(kept.filter((k) => !/python/.test(k)), [], 'and it is not remembered as an answer');
  // One saved by an older version is not believed either.
  const old = await checkText('See arXiv:1706.03762.', { gaps: {}, cache: { get: () => ({ status: 200, body: '<html>Please sign in</html>' }), set() {}, save() {} }, fetch: async () => { throw new Error('offline'); } });
  assert.deepStrictEqual([old.wrong, old.notChecked.map((n) => n.lookup)], [[], ['failed']]);
});

test('a claim it declines comes with the closest reading', async () => {
  const closest = async (t) => (await checkText(t, { offline: true })).notChecked.map((n) => n.closest).filter(Boolean);
  for (const [text, reading] of [
    ['We changed 12 files, 3 new, 4 renamed and 5 edited, for a total of 12.', '3 + 4 + 5 = 12'],
    ['We tested 3 models on 4 datasets, for a total of 12 runs.', '3 × 4 = 12'],
    ['Runs took 12, 18 and 24 ms, a mean of 20 ms over 5 runs.', 'mean of 12, 18, 24 = 18'],
    ['Sales were 3, 5 and 9 million, an average of 5.7 million.', 'mean of 3, 5, 9 million = about 5.67 million'],
    ['A total of 266 students: 100 from grade 7, 110 from grade 8, 30 from grade 9 and 26 from grade 10.', '100 + 110 + 30 + 26 = 266'],
    ['$1.2M + $0.3M = $1.6M', '$1.2M + $0.3M = $1,500,000'],
    ['| a | Rate |\n|---|---|\n| x | 10% |\n| y | 20% |\n| Mean | 19% |', 'the simple mean of the 2 rows is 15%'],
    ['| a | Score |\n|---|---|\n| x | 7 |\n| y | 9 |\n| Total | 8 |', 'the 2 rows doomdiff could read add up to 16, and average 8'],
  ]) assert.deepStrictEqual(await closest(text), [reading.replace(', and average 8', '')], text);
  // Labels are not a reading: nothing sensible to show.
  assert.deepStrictEqual(await closest('Phases 1, 2 and 3, for a total of 12 weeks.'), []);
  assert.match(renderReport(await checkText('We tested 3 models on 4 datasets, for a total of 12 runs.', { offline: true })), /closest reading: 3 × 4 = 12/);
});
