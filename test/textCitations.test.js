'use strict';
// Citation lookups against recorded responses (test/recorded/citations.json,
// trimmed to the fields the code reads). Nothing here touches the network: an
// address with no recording fails the test.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extract } = require('../src/text/extract');
const { checkNumbers } = require('../src/text/numbers');
const { checkCitations, openCache, titleOverlap, surnames, judge, isPrivate, fromCsl, USER_AGENT } = require('../src/text/citations');

const RECORDED = JSON.parse(fs.readFileSync(path.join(__dirname, 'recorded', 'citations.json'), 'utf8'));
const doc = (n) => extract(fs.readFileSync(path.join(__dirname, n), 'utf8'));
const netError = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

function replay(over = {}) {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (over[url]) return over[url](opts);
    if (/no-such-site/.test(url)) throw netError('ENOTFOUND');
    const r = RECORDED[url];
    if (!r) throw new Error(`no recording for ${url}`);
    return new Response(r.body, { status: r.status });
  };
  return { fetch, calls };
}
const check = (extracted, opts = {}) => { const r = replay(opts.over); return checkCitations(extracted, { fetch: r.fetch, gaps: {}, ...opts }).then((out) => ({ ...out, calls: r.calls })); };

test('known answers: each kind of fault gets its own name', async () => {
  const r = await check(doc('fixtures/citations.md'));
  assert.deepStrictEqual(r.findings.map((f) => `${f.line} ${f.label}`), [
    '4 fabricated citation', '4 fabricated citation', '4 fabricated citation', '6 dead link', '7 dead link',
    '13 mismatched citation', '15 mismatched citation', '17 fabricated citation', '19 mismatched citation']);
  assert.strictEqual(r.checked.length, 5, 'three real ids, a live page and a correct reference');
  const by = (line) => r.findings.find((f) => f.line === line);
  assert.match(by(13).correct, /DOI 10\.1038\/nature14539 is "Deep learning", LeCun/);
  assert.match(by(15).why, /none of the authors/);
  assert.match(by(19).correct, /DOI 10\.1038\/s41586-019-1682-5/, 'the real paper is named when only the DOI is wrong');
  for (const f of r.findings) assert.ok(f.quote && f.stated && f.correct && f.why);
});

test('three real reports: 12 references found, the invented one proven, no real one called wrong', async () => {
  const want = { 'teacher-burnout': [4, 0, 5], 'battery-recycling': [4, 0, 2], 'remote-work': [4, 0, 3] };
  for (const [n, [ok, not, inText]] of Object.entries(want)) {
    const r = await check(doc(`real/${n}.md`));
    assert.deepStrictEqual(r.findings.map((f) => f.quote.slice(0, 18)), n === 'teacher-burnout' ? ['Osei, K. A. (2019)'] : [], `${n}: a real paper must never be called wrong`);
    assert.deepStrictEqual([r.checked.length, r.notChecked.length, r.inText], [ok, not, inText], n);
  }
  const [osei] = (await check(doc('real/teacher-burnout.md'))).findings;
  assert.strictEqual(osei.label, 'fabricated citation');
  assert.match(osei.correct, /Niipare, pages 25–52.*pages 53–68/);
});

test('the reports: the one wrong mean is caught, and the price lines are checked', () => {
  const n = (f) => checkNumbers(doc(`real/${f}.md`));
  assert.deepStrictEqual(n('teacher-burnout').findings.map((f) => [f.line, f.stated, f.correct]), [[47, '48', 'about 49.3']]);
  assert.deepStrictEqual([n('battery-recycling').findings, n('remote-work').findings], [[], []]);
  assert.strictEqual(n('battery-recycling').checked.length, 4, 'three price lines and their total');
  assert.strictEqual(n('remote-work').checked.length, 1);
});

test('titles: the same work written differently, and different works written alike', () => {
  const same = [['Burnout: Thirty-five years of research and practice', 'Burnout: 35 years of research and practice'],
    ['Does working from home work?', 'Does Working from Home Work? Evidence from a Chinese Experiment *'],
    ['Economie circulaire et énergie', 'Économie Circulaire et Energie']];
  for (const [a, b] of same) assert.ok(titleOverlap(a, b) >= 0.95, `${a} / ${b}`);
  const other = [['Secondary employment and occupational stress among basic school teachers in Ghana', 'OCCUPATIONAL STRESS AMONG SECONDARY SCHOOL TEACHERS'],
    ['Teacher burnout in Kenya', 'Teacher burnout in Ghana'], ['Deep learning', 'Deep learning for vision']];
  for (const [a, b] of other) assert.ok(titleOverlap(a, b) < 0.85, `${a} / ${b}`);
});

// 32 real papers, titled the way people write them, against Crossref's own record:
// spelled numbers, ampersands, dropped subtitles, dashes, British spelling, accents.
test('ordinary differences in a title never make a real paper look fake', () => {
  const papers = JSON.parse(fs.readFileSync(path.join(__dirname, 'recorded', 'titles.json'), 'utf8'));
  assert.ok(papers.length >= 30);
  for (const p of papers) {
    const record = fromCsl(p.record);
    assert.strictEqual(judge({ title: p.cited, authors: `${p.author}, X.`, year: record.year }, record).verdict, 'match', `${p.how}: ${p.cited}`);
  }
});

test('a matching author and year always outweighs a different title', () => {
  const nameless = { title: 'Planetary boundaries: Guiding human development', fullTitle: 'Planetary boundaries: Guiding human development', authors: [], given: [], years: [2015], year: 2015 };
  assert.strictEqual(judge({ title: 'Planetary boundaries', authors: 'Steffen, W.', year: 2015 }, nameless).verdict, 'unsure', 'a record with no authors cannot accuse anyone');
  const record = { title: 'Something else entirely', fullTitle: 'Something else entirely', authors: ['Osei'], given: [], years: [2019], year: 2019 };
  assert.strictEqual(judge({ title: 'Teacher burnout in Ghana', authors: 'Osei, K.', year: 2019 }, record).verdict, 'unsure');
  for (const [cited, real] of [['Mueller, H.', 'Müller'], ['Vetterline, W.', 'Vetterling'], ['Garcia, J.', 'García']]) {
    assert.strictEqual(judge({ title: 'Something else entirely', authors: cited, year: 2019 }, { ...record, authors: [real] }).verdict, 'match', cited);
  }
});

// A made-up journal, so each way the page check could go wrong can be set up.
const REFERENCE = '## References\n\nBrandt, H. (2019). Adaptive pruning of lattice models. *Journal of Tests*, 8(1), 44–61.';
const article = (page, family, title, more = {}) => ({ DOI: `10.1/${page}`, title: [title], author: [{ family }], issued: { 'date-parts': [[2019]] }, volume: '8', page, ...more });
const NEIGHBOURS = [article('25-52', 'Niipare', 'Teaching literacy'), article('53-68', 'Kuyokwa', 'Substance use')];
async function pages(items, { journals = [{ title: 'Journal of Tests', ISSN: ['1111-1111'] }], total = items.length, reference = REFERENCE, search = [] } = {}) {
  const reply = (o) => new Response(JSON.stringify({ message: o }), { status: 200 });
  const r = await checkCitations(extract(reference), { gaps: {}, fetch: async (u) => (/\/journals\?/.test(u) ? reply({ items: journals }) : /\/journals\//.test(u) ? reply({ items, 'total-results': total }) : reply({ items: search })) });
  return { found: r.findings, not: r.notChecked.map((n) => n.reason).join() };
}

test('pages that belong to other articles prove a reference fabricated', async () => {
  const { found } = await pages(NEIGHBOURS);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].label, 'fabricated citation');
  assert.strictEqual(found[0].stated, 'pages 44–61 of Journal of Tests, volume 8');
  assert.match(found[0].correct, /"Teaching literacy", Niipare, pages 25–52.*"Substance use", Kuyokwa, pages 53–68/);
});

test('without that proof it stays unverified, with the reason', async () => {
  const cases = {
    'journal not indexed': [[], { journals: [] }, /no journal called exactly/],
    'two journals of that name': [NEIGHBOURS, { journals: [1, 2].map((n) => ({ title: 'Journal of Tests', ISSN: [`${n}`], counts: { 'total-dois': 5 } })) }, /2 journals called/],
    'nothing from that volume': [[article('25-52', 'A', 'B', { volume: '9' })], {}, /nothing from volume 8/],
    'a gap where the article would be': [[article('25-43', 'Niipare', 'Teaching literacy'), article('62-68', 'Kuyokwa', 'Substance use')], {}, /no article on the cited pages/],
    'only part of the pages taken': [[NEIGHBOURS[0]], {}, /only some of the cited pages/],
    'neighbours sharing the first and last page': [[article('40-44', 'Niipare', 'Teaching literacy'), article('61-68', 'Kuyokwa', 'Substance use')], {}, /only some of the cited pages/],
    'the cited issue is not in Crossref': [NEIGHBOURS.map((a) => ({ ...a, issue: '6' })), {}, /nothing from issue 1/],
    'no issue number given, and a supplement is possible': [NEIGHBOURS.map((a) => ({ ...a, issue: '6' })), { reference: REFERENCE.replace('8(1)', '8') }, /no issue number/],
    'numbering restarts in each issue': [[...NEIGHBOURS, article('30-60', 'Taye', 'Another issue')], {}, /start again in each issue/],
    'another article by the same author': [[NEIGHBOURS[0], article('53-68', 'Brandt', 'A different study')], {}, /same author/],
    'the whole volume could not be seen': [NEIGHBOURS, { total: 5000 }, /^page check not attempted: Journal of Tests publishes too much/],
    'a full-issue record covers everything': [[article('1-99', 'Editors', 'Full issue')], {}, /no article on the cited pages/],
    'the paper is there, on other pages': [[...NEIGHBOURS, article('90-99', 'Brandt', 'Adaptive pruning of lattice models')], {}, /in that volume, but on page 90-99/],
    'a similar title by the same author': [NEIGHBOURS, { search: [article('1-9', 'Brandt', 'Pruning of adaptive models')] }, /similar title by the same author/],
  };
  for (const [name, [items, opts, reason]] of Object.entries(cases)) {
    const r = await pages(items, opts);
    assert.deepStrictEqual(r.found, [], name);
    assert.match(r.not, reason, name);
  }
});

test('a giant journal: said to be not attempted, the same way every time, with no page lookup', async () => {
  for (const name of ['Science', 'Nature', 'The Lancet', 'The New England Journal of Medicine', 'Proceedings of the National Academy of Sciences']) {
    let pageLookups = 0;
    const r = await checkCitations(extract(REFERENCE.replace('Journal of Tests', name)), { gaps: {}, fetch: async (u) => { if (/\/journals/.test(u)) pageLookups++; return new Response('{"message":{"items":[]}}', { status: 200 }); } });
    assert.strictEqual(pageLookups, 0, name);
    assert.match(r.notChecked[0].reason, new RegExp(`^page check not attempted: ${name} publishes too much`));
    assert.ok(!r.notChecked[0].canChange, 'a rerun would not help, so it does not suggest one');
  }
});

test('one- and two-page letters: a hidden neighbour is never accused', async () => {
  const letters = [article('185-186', 'A', 'First letter'), article('187-188', 'B', 'Third letter')];
  const r = await pages(letters, { reference: REFERENCE.replace('44–61', '186–187') });
  assert.deepStrictEqual(r.found, []);
});

test('a close call is never a finding', () => {
  const record = { title: 'Teacher burnout in Ghana', fullTitle: 'Teacher burnout in Ghana', authors: ['Osei', 'Mensah'], years: [2019], year: 2019 };
  const v = (claim) => judge({ title: 'Teacher burnout in Ghana', authors: 'Osei, K., & Mensah, P.', year: 2019, ...claim }, record).verdict;
  assert.strictEqual(v({}), 'match');
  assert.strictEqual(v({ title: 'Teacher burnout in Kenya' }), 'unsure', 'similar title');
  assert.strictEqual(v({ authors: 'Osei, K., Mensah, P., & Boateng, A.' }), 'unsure', 'one extra author');
  assert.strictEqual(v({ year: 2012 }), 'unsure', 'wrong year');
  assert.strictEqual(v({ title: 'Lattice pruning for tiny models' }), 'unsure', 'the author and year still agree');
  assert.strictEqual(v({ title: 'Lattice pruning for tiny models', year: 2012 }), 'mismatch');
  assert.strictEqual(v({ authors: 'Brandt, H., & Lindqvist, P.' }), 'mismatch');
  assert.deepStrictEqual(surnames('Velázquez-Martínez, O., Valio, J., & van der Berg, A. B.'), ['Velázquez-Martínez', 'Valio', 'van der Berg']);
});

test('--offline looks nothing up and lists everything', async () => {
  const e = doc('fixtures/citations.md');
  const r = await check(e, { offline: true });
  assert.strictEqual(r.calls.length, 0);
  assert.deepStrictEqual([r.findings.length, r.checked.length], [0, 0]);
  assert.strictEqual(r.notChecked.length, 14);
  assert.ok(r.notChecked.every((n) => n.reason === 'not looked up (--offline)'));
});

test('no network: said once, plainly, and never a finding', async () => {
  let calls = 0;
  const r = await checkCitations(doc('fixtures/citations.md'), { gaps: {}, fetch: async () => { calls++; throw netError('ENOTFOUND'); } });
  assert.strictEqual(r.network.unreachable, true);
  assert.deepStrictEqual(r.findings, [], 'a site is not dead because this computer is offline');
  assert.ok(r.notChecked.length === 14 && r.notChecked.every((n) => n.reason === 'the network could not be reached, rerun may resolve this' && n.canChange));
  assert.strictEqual(calls % 2, 0, 'one retry each');
});

test('one retry on a network error; none on a timeout or a refusal', async () => {
  const url = 'https://www.crossref.org/';
  const run = async (reply) => {
    let n = 0;
    const r = await check(extract(`See ${url} now.`), { timeout: 40, over: { [url]: (o) => reply(++n, o) } });
    return [n, r.checked.length, r.notChecked.map((x) => x.reason)[0]];
  };
  assert.deepStrictEqual(await run((n) => { if (n === 1) throw netError('ECONNRESET'); return new Response('', { status: 200 }); }), [2, 1, undefined]);
  assert.deepStrictEqual(await run((_, o) => new Promise((_ok, no) => o.signal.addEventListener('abort', () => no(new Error('aborted'))))), [1, 0, 'lookup timed out, rerun may resolve this (the site did not answer)']);
  assert.deepStrictEqual(await run(() => new Response('', { status: 403 })), [1, 0, 'the site refused an automated check (403); the page may be fine']);
});

// The same document gives the same verdict, or the report says why it did not.
test('a verdict that a timeout changed says a rerun may resolve it', async () => {
  const stuck = (o) => new Promise((_ok, no) => o.signal.addEventListener('abort', () => no(new Error('aborted'))));
  const slow = (match) => async (url, o) => (match.test(url) ? stuck(o) : replay().fetch(url, o));
  const run = (file, match) => checkCitations(doc(file), { gaps: {}, timeout: 60, searchTimeout: 60, fetch: slow(match) });
  const full = await check(doc('real/teacher-burnout.md'));
  for (const match of [/works\?rows=5/, /\/journals\?/, /\/journals\//]) {
    const r = await run('real/teacher-burnout.md', match);
    assert.deepStrictEqual(r.findings, [], `${match}: no accusation without the proof`);
    const osei = r.notChecked.find((n) => /^Osei/.test(n.quote));
    assert.match(osei.reason, /^lookup timed out, rerun may resolve this/, String(match));
    assert.strictEqual(osei.canChange, true);
  }
  assert.strictEqual(full.findings.length, 1);
  // An unregistered DOI is a fact; that the paper is fake is not, until the search answers.
  const f = (await run('fixtures/citations.md', /works\?rows=5/)).findings.filter((x) => x.line === 17 || x.line === 19);
  assert.deepStrictEqual(f.map((x) => [x.label, x.canChange]), [['mismatched citation', true], ['mismatched citation', true]]);
  assert.match(f[0].why, /not registered.*rerun may resolve this/);
});

test('a dead site is found whatever order the answers arrive in', async () => {
  const text = 'https://www.no-such-site-doomdiff-test.org/paper and https://www.crossref.org/';
  const late = async (url, o) => { if (/crossref/.test(url)) await new Promise((ok) => setTimeout(ok, 30)); return replay().fetch(url, o); };
  const r = await checkCitations(extract(text), { gaps: {}, fetch: late });
  assert.deepStrictEqual(r.findings.map((x) => x.label), ['dead link']);
});

test('at most five at once overall, and one at a time for a service with limits', async () => {
  let now = 0; let peak = 0; const crossref = { now: 0, peak: 0 };
  const slow = async (url) => {
    const c = /api\.crossref/.test(url);
    peak = Math.max(peak, ++now); if (c) crossref.peak = Math.max(crossref.peak, ++crossref.now);
    await new Promise((ok) => setTimeout(ok, 5));
    now--; if (c) crossref.now--;
    return new Response(/doi\.org\/api/.test(url) ? '{"responseCode":1}' : '{"message":{"title":["x"]}}', { status: 200 });
  };
  const text = Array.from({ length: 20 }, (_, i) => `https://site${i}.org/a and doi:10.1000/a${i}.`).join('\n');
  await checkCitations(extract(text), { fetch: slow, gaps: { 'api.crossref.org': () => 1 } });
  assert.strictEqual(peak, 5);
  assert.strictEqual(crossref.peak, 1);
});

test('nothing is fetched twice in a session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-cites-'));
  try {
    const first = await check(doc('real/remote-work.md'), { cache: openCache(dir) });
    assert.strictEqual(new Set(first.calls.map((c) => c.url)).size, first.calls.length);
    const again = await check(doc('real/remote-work.md'), { cache: openCache(dir) });
    assert.strictEqual(again.calls.length, 0);
    assert.strictEqual(again.checked.length, 4);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what is sent: the tool name and the citation, no email and no document text', async () => {
  assert.match(USER_AGENT, /^doomdiff\/\d+\.\d+\.\d+( \(\+https:\/\/[^\s@]+\))?$/);
  const r = await check(doc('real/teacher-burnout.md'));
  for (const c of r.calls) {
    assert.deepStrictEqual(Object.keys(c.headers).sort(), ['accept', 'user-agent']);
    assert.strictEqual(c.headers['user-agent'], USER_AGENT);
    assert.ok(!/@|mailto/i.test(decodeURIComponent(c.url)), c.url);
    assert.ok(!/attrition|Kenyan|exhaustion/i.test(c.url), 'text from the body of the document');
  }
});

test('addresses on this computer or a private network are never requested', async () => {
  for (const u of ['http://localhost:3000/x', 'http://127.0.0.1/', 'http://192.168.1.1/a', 'http://10.0.0.5/', 'http://intranet/page', 'http://printer.local/', 'https://example.com/x', 'http://[::1]/']) assert.ok(isPrivate(u), u);
  assert.ok(!isPrivate('https://www.nature.com/x'));
  const r = await check(extract('see http://192.168.1.1/admin today'));
  assert.strictEqual(r.calls.length, 0);
  assert.match(r.notChecked[0].reason, /private/);
});

test('only citations.js can reach the network', () => {
  const src = path.join(__dirname, '..', 'src');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const users = walk(src).filter((f) => /\bfetch\s*\(|globalThis\.fetch|require\(['"](?:node:)?(?:https?|net|tls|dns|http2|dgram)['"]\)/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(src, f).replace(/\\/g, '/'));
  assert.deepStrictEqual(users, ['text/citations.js']);
});
