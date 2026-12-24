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
  assert.match(out, /NOT CHECKED {5}2 results below could change on a rerun, because a lookup failed or timed out/);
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
