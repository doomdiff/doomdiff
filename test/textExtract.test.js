'use strict';
// The extractor only: what it pulls out of a document, and what it admits it
// could not read. Nothing here judges whether a claim is right, and nothing
// touches the network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { extract } = require('../src/text/extract');

const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', `${n}.md`), 'utf8');
const of = (r, kind) => r.items.filter((i) => i.kind === kind);
const one = (text, kind) => { const xs = of(extract(text), kind); assert.strictEqual(xs.length, 1, `${text}: ${xs.length} ${kind}`); return xs[0]; };
const none = (text, kind) => assert.deepStrictEqual(of(extract(text), kind).map((i) => i.quote), [], text);
const kinds = (r) => r.items.map((i) => `${i.line} ${i.kind}`);
const sum = (e) => `${e.operands.map((o, i) => o.value + (e.ops[i] ? ` ${e.ops[i]} ` : '')).join('')} = ${e.result.value}`;

test('clean fixture: every claim, on its line', () => {
  const r = extract(fixture('clean'));
  assert.deepStrictEqual(kinds(r), ['3 citation', '4 arxiv', '5 doi', '5 link', '7 isbn', '11 equation', '11 equation', '12 percentOf', '13 change', '15 table']);
  assert.deepStrictEqual(r.skipped, []);
});

test('fabricated fixture: the invented DOI and the broken sum come out as written', () => {
  const r = extract(fixture('fabricated'));
  assert.deepStrictEqual(kinds(r), ['3 doi', '5 equation']);
  assert.strictEqual(r.items[0].doi, '10.1038/s41586-2031-99999-x');
  assert.strictEqual(sum(r.items[1]), '128 + 94 = 232', 'not corrected here');
  assert.strictEqual(r.items[1].quote, '128 + 94 = 232');
});

test('mixed fixture: claims in order, and what was skipped is stated', () => {
  const r = extract(fixture('mixed'));
  assert.deepStrictEqual(kinds(r), ['3 citation', '4 doi', '4 doi', '7 arxiv', '7 link', '10 link',
    '14 change', '15 change', '16 percentOf', '17 equation', '18 equation', '19 percentOf', '26 table']);
  assert.deepStrictEqual(r.skipped.map((s) => `${s.line} ${s.what}`), ['5 looks like a citation, but nothing confirms it', '5 looks like a citation, but nothing confirms it', '20 equation doomdiff could not read', '22 code block', '33 table with figures but no total or average row, nothing to recompute']);
});

test('quotes and offsets point at the text; CRLF and a BOM change nothing', () => {
  const text = fixture('mixed');
  const r = extract(text);
  for (const i of r.items) {
    assert.strictEqual(text.slice(i.start, i.end), i.quote);
    assert.strictEqual(text.slice(0, i.start).split('\n').length, i.line);
  }
  assert.deepStrictEqual(extract('\uFEFF' + text.replace(/\n/g, '\r\n')), r);
});

test('links: brackets in addresses, trailing punctuation, reference style, images', () => {
  assert.strictEqual(one('See https://en.wikipedia.org/wiki/Set_(mathematics).', 'link').url, 'https://en.wikipedia.org/wiki/Set_(mathematics)');
  assert.strictEqual(one('(https://a.co/x)', 'link').url, 'https://a.co/x');
  assert.strictEqual(one('[d](https://a.co/v_(2).csv "T")', 'link').url, 'https://a.co/v_(2).csv');
  assert.strictEqual(one('[r]: https://a.co/r', 'link').form, 'reference');
  assert.strictEqual(one('![i](https://a.co/i.png)', 'link').form, 'image');
  none('[top](#top) and [mail](mailto:a@b.c)', 'link');
  assert.strictEqual(extract('[local](./a.md)').skipped[0].what, 'link that is not a web address');
});

test('DOIs, arXiv ids and ISBNs, bare or inside their own site address', () => {
  assert.strictEqual(one('doi: 10.1000/xyz(2020)12.', 'doi').doi, '10.1000/xyz(2020)12');
  assert.strictEqual(one('https://doi.org/10.1000/abc', 'doi').doi, '10.1000/abc');
  none('https://doi.org/10.1000/abc', 'link'); // one claim, not two
  assert.strictEqual(one('arXiv:1706.03762v5', 'arxiv').id, '1706.03762v5');
  assert.strictEqual(one('arXiv:hep-th/9901001', 'arxiv').id, 'hep-th/9901001');
  assert.strictEqual(one('https://arxiv.org/pdf/1706.03762.pdf', 'arxiv').id, '1706.03762');
  assert.strictEqual(one('ISBN 0-8044-2957-X', 'isbn').isbn, '080442957X');
  assert.strictEqual(one('978-3-16-148410-0', 'isbn').isbn, '9783161484100');
});

test('PubMed ids, written out or as an address', () => {
  for (const s of ['PMID: 27265691', 'PMID 27265691', 'https://pubmed.ncbi.nlm.nih.gov/27265691/', 'https://www.ncbi.nlm.nih.gov/pubmed/27265691']) {
    assert.strictEqual(one(s, 'pmid').pmid, '27265691', s);
    none(s, 'link');
  }
});

test('a DOI containing < is skipped, never cut in half', () => {
  const r = extract('https://doi.org/10.1002/(SICI)1097-0258(19980815)17:15<1661::AID-SIM968>3.0.CO;2-2');
  assert.deepStrictEqual(r.items, []);
  assert.strictEqual(r.skipped[0].what, 'DOI containing < or >');
});

test('citations: the title only when its edges are clear', () => {
  const t = (s) => { const c = one(s, 'citation'); return [c.title, c.titleFrom, c.authors, c.year]; };
  assert.deepStrictEqual(t('"Deep Learning" (LeCun et al., 2015)'), ['Deep Learning', 'quotes', 'LeCun et al.', 2015]);
  assert.deepStrictEqual(t('*On the Origin\nof Species* (Darwin, C., 1859)'), ['On the Origin of Species', 'emphasis', 'Darwin, C.', 1859]);
  none('*On the Origin of Species* (Darwin, 1859)', 'citation'); // real, but skipped: one name and a year is not enough
  assert.deepStrictEqual(t('[BERT](https://arxiv.org/abs/1810.04805) (Devlin et al., 2019)'), ['BERT', 'link', 'Devlin et al.', 2019]);
  assert.deepStrictEqual(t('as Thinking, Fast and Slow (Kahneman, 2011, p. 4) says'), ['Thinking, Fast and Slow', 'capitals', 'Kahneman', 2011]);
  assert.deepStrictEqual(t('deep residual learning for images (He et al., 2016)'), [null, null, 'He et al.', 2016]);
  assert.strictEqual(of(extract('both (Smith et al., 2020; Jones & Lee, 2021a)'), 'citation').length, 2);
  none('opened (May, 2021) on (Windows 2019)', 'citation');
});

test('never invents a citation: a name and a year need something to confirm them', () => {
  const maybe = 'looks like a citation, but nothing confirms it';
  for (const s of ['the Summer Olympics (Tokyo, 2021)', 'the Summer Olympics (Atlanta, 1996) reported that crowds grew', 'World Cup (Japan and Korea, 2002)',
    'the Paris Agreement (Paris, 2015)', 'Model Y (Tesla, 2020)', 'Host cities (Athens, 2004)', 'offices (Washington D.C., 2010)', 'Avatar (2009) showed it', 'Tom and Jerry (2021) showed it',
    '## Sources\n\n- Summer Olympics (Tokyo, 2021)']) {
    const r = extract(s);
    assert.deepStrictEqual(of(r, 'citation'), [], s);
    assert.deepStrictEqual(r.skipped.map((x) => x.what), [maybe], `${s}: must be stated as skipped`);
  }
  const why = (s) => of(extract(s), 'citation').map((c) => c.evidence);
  assert.deepStrictEqual(why('(Kahneman, 2011, p. 14)'), ['page number']);
  assert.deepStrictEqual(why('Deep Learning Book (Goodfellow, I., 2016)'), ['initials']);
  assert.deepStrictEqual(why('according to Clean Code Handbook (Martin, 2008)'), ['wording'], 'Martin is not a month');
  assert.deepStrictEqual(why('Smith (2020) differs from Tokyo (2021).\n\n## References\n\nSmith, J. (2020). A title here. Journal, 3.'), ['reference list', 'reference list']);
});

test('authors, a quoted title, and a venue with the year', () => {
  const c = one('see Feldthaus, Schäfer and Tip, "Efficient Construction of Call Graphs" (ICSE 2013), which', 'citation');
  assert.deepStrictEqual([c.authors, c.title, c.year, c.evidence], ['Feldthaus, Schäfer and Tip', 'Efficient Construction of Call Graphs', 2013, 'authors, title and venue']);
  assert.strictEqual(one('Vaswani et al., *Attention Is All You Need* (NeurIPS 2017)', 'citation').title, 'Attention Is All You Need');
  for (const s of ['Queen, "Bohemian Rhapsody" (1975)', 'Lennon and McCartney, "Let It Be Me Now" (1970)', 'Lennon, "Working Class Hero" (EMI 1970)', 'Paris and London, "A Tale of Cities" (BBC 1980)']) {
    none(s, 'citation');
    assert.strictEqual(extract(s).skipped.length, 1, `${s}: stated, not dropped`);
  }
});

test('"et al." in the shapes people write it', () => {
  for (const s of ['Smith et al. (2020) showed', 'In Smith et al., 2020, we', 'as [Smith et al., 2020] say', "Smith et al.'s (2020) view", 'Smith and colleagues (2020)', '(Smith et al., *Patterns* 2020)', '[Smith et al. (2020)](https://a.co/p)']) {
    const c = one(s, 'citation');
    assert.deepStrictEqual([c.authors, c.year, c.title], ['Smith et al.', 2020, null], s);
  }
  none('Cloudflare et al. block bots', 'citation');
});

test('reference lists: numbered, plain, or under an underlined heading', () => {
  const entries = [
    ['Vaswani, A., Shazeer, N., & Parmar, N. (2017). Attention is all you need. *NeurIPS*, 30.', 'Vaswani, A., Shazeer, N., & Parmar, N.', 2017, 'Attention is all you need'],
    ['J. Devlin, M.-W. Chang, and K. Lee, "BERT: Pre-training," in *Proc. NAACL*, 2019, pp. 4171–4186.', 'J. Devlin, M.-W. Chang, and K. Lee', 2019, 'BERT: Pre-training'],
    ['LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521:436-444.', 'LeCun Y, Bengio Y, Hinton G', 2015, 'Deep learning'],
    ['Kahneman, Daniel. *Thinking, Fast and Slow*. Farrar, 2011.', 'Kahneman, Daniel', 2011, 'Thinking, Fast and Slow'],
    ['World Health Organization. (2021). Global report on ageism. https://www.who.int/x/2020', 'World Health Organization', 2021, 'Global report on ageism'],
    ['Cooley, James W., and John W. Tukey, 1965, "An algorithm for series," *Math. Comput.* 19: 297-301.', 'Cooley, James W., and John W. Tukey', 1965, 'An algorithm for series'],
    ['Fornberg B. (1988) Finite Difference Formulas, Mathematics of Computation 51, no. 184.', 'Fornberg B.', 1988, null],
  ];
  const want = entries.map((e) => e.slice(1));
  const read = (doc) => of(extract(doc), 'citation').map((c) => [c.authors, c.year, c.title]);
  assert.deepStrictEqual(read('## References\n\n' + entries.map((e, i) => `${i + 1}. ${e[0]}`).join('\n')), want);
  assert.deepStrictEqual(read('Bibliography\n============\n\n' + entries.map((e) => e[0]).join('\n\n') + '\n\n## Next\n\nText.'), want);
  const r = extract('## References\n\n- Internal survey results, 2023\n- [`a-2026-file.md`](a-2026-file.md)');
  assert.deepStrictEqual(r.skipped.filter((s) => /entry/.test(s.what)).map((s) => s.quote), ['Internal survey results, 2023']);
});

test('www. addresses without a scheme', () => {
  assert.strictEqual(one('see www.example.com/page.', 'link').url, 'https://www.example.com/page');
  assert.strictEqual(one('[x](www.example.com)', 'link').url, 'https://www.example.com');
  none('mail me@www.example.com', 'link');
});

test('equations: units, scales, signs, and exact decimal strings', () => {
  const e = one('3 boxes x 4 kg = 12 kg', 'equation');
  assert.deepStrictEqual([e.operands[0].unit, e.operands[1].unit, e.result.unit], ['boxes', 'kg', 'kg']);
  assert.strictEqual(sum(one('3x4=12', 'equation')), '3 * 4 = 12');
  assert.strictEqual(sum(one('**12** x 4 = **48**', 'equation')), '12 * 4 = 48');
  assert.strictEqual(sum(one('-5 + 3 = -2', 'equation')), '-5 + 3 = -2');
  assert.strictEqual(sum(one('0.10 + 0.20 = 0.30', 'equation')), '0.10 + 0.20 = 0.30');
  assert.strictEqual(one('100 ÷ 3 ≈ 33.3', 'equation').approx, true);
  const m = one('$1.2 million + $300k = $1.5 million', 'equation');
  assert.deepStrictEqual(m.operands.map((o) => [o.currency, o.value, o.scale]), [['$', '1.2', 6], ['$', '300', 3]]);
  assert.strictEqual(one('$3 + 4 = 7$', 'equation').operands[0].currency, null, 'maths markup, not dollars');
  assert.strictEqual(one('12 x 4 = 48 jobs ran', 'equation').result.unit, null, 'a word after the result is not a unit');
});

test('part of a longer sum is never read as the whole of it', () => {
  for (const s of ['n + 2 + 3 = 10', '2 + 3 = 4 + 1', '(2 + 3) x 4 = 20', '2^3 + 1 = 9', 'Pages 10-20 = 11 pages', '1 + '.repeat(50) + '1 = 51']) {
    const r = extract(s);
    assert.deepStrictEqual(r.items, [], s);
    assert.strictEqual(r.skipped.length, 1, `${s}: must be stated as not read`);
  }
  assert.deepStrictEqual(extract('x = 5 and rate = 40%').skipped, [], 'an assignment is not a sum');
});

test('percentages of an amount, and changes from A to B', () => {
  const p = one('40% of 250 is 100.', 'percentOf');
  assert.deepStrictEqual([p.percent, p.of.value, p.result.value], ['40', '250', '100']);
  assert.strictEqual(one('40% of 250 customers replied', 'percentOf').result, null);
  const c = (s) => { const x = one(s, 'change'); return [x.from.value, x.to.value, x.percent, x.direction, x.points]; };
  assert.deepStrictEqual(c('up from 80 to 100, a 25% increase'), ['80', '100', '25', 'up', false]);
  assert.deepStrictEqual(c('up 25% from 80 to 100'), ['80', '100', '25', 'up', false]);
  assert.deepStrictEqual(c('from 80 to 100 users, an increase of 25%'), ['80', '100', '25', 'up', false]);
  assert.deepStrictEqual(c('fell from 50 in 2022 to 40 in 2023 (down 20%)'), ['50', '40', '20', 'down', false]);
  assert.deepStrictEqual(c('rose from 40% to 50%, a 10 percentage point increase'), ['40', '50', '10', 'up', true]);
});

test('tables: columns with a stated total; none without one', () => {
  const t = of(extract(fixture('mixed')), 'table');
  assert.strictEqual(t.length, 1, 'the table with no total row is not a claim');
  assert.deepStrictEqual(t[0].columns.map((c) => [c.name, c.values.map((v) => v.value), c.total.value, c.total.line]),
    [['Orders', ['410', '365', '225'], '1010', 31], ['Share', ['41', '36.5', '22.5'], '100', 31]]);
  const u = one('| a | n |\n|---|---|\n| x | 1 |\n| y | n/a |\n| Total | 1 |', 'table');
  assert.deepStrictEqual(u.columns[0].unread, [{ line: 4, label: 'y', raw: 'n/a' }]);
});

test('hostile input stays fast', () => {
  const t0 = performance.now();
  for (const s of ['1 + ', '[', '*a ', 'from 1 to ', '(A B ', '` ', 'AbC', 'Smith (2020) ', 'the 45 ']) extract(s.repeat(5000));
  for (const s of ['Smith, J., ', 'Ab ', 'Ab, ', 'Ab-Cd ']) extract(`## References\n\n- ${s.repeat(2000)}(2020). T.`); // thousands of authors
  assert.ok(performance.now() - t0 < 5000);
});

test('nothing source-shaped disappears: what cannot be read is listed with a reason', () => {
  for (const s of ['(Reuters, May 2026)', '(Edison 2025)', 'Smith (2020) is clear', 'In Smith and Jones (2020) we', 'a 2023 Stanford study said', 'according to Gartner, yes',
    'a survey by Pew Research Center', '(OpenAI, 2023)', 'GPT-4 (2023)', 'see [3] and [4]', 'PMC1234567', 'Smith et al. showed', 'read reuters.com/article today', '[^1]: Smith, some book',
    'Dahl, Deborah, et al. ATIS3 Data. Philadelphia, 1995.', 'in Nature, 2019']) {
    const r = extract(s);
    assert.ok(r.skipped.length >= 1 && r.skipped.every((x) => x.what && x.quote), `${s}: vanished`);
    assert.deepStrictEqual(of(r, 'citation'), [], `${s}: must not be promoted to a citation`);
  }
  for (const s of ['(May 2026)', '(June 24, 2024)', '(as of 2024)', 'in 2023 we', 'The (2020) draft']) assert.deepStrictEqual(extract(s).skipped, [], `${s}: a date is not a source`);
});

test('every leftover number is listed', () => {
  const left = (s) => extract(s).figures.length + extract(s).skipped.length;
  for (const s of ['sales rose 30%', 'it cost $400', 'the 45 staff', '~25% more', 'a 3x gain', '10ms latency', '50–60 people', '1,200 (est)', 'European 1.234,56', '1/3 of people', 'ratio 3:1', '-5 degrees',
    '£3m deal', '12 times 4 is 48', '| a | n |\n|---|---|\n| b | 6 |']) assert.ok(left(s) >= 1, `${s}: vanished`);
  for (const s of ['Version 2.1.3', 'at 10:30', '3. Third item', '## 3 Results', 'Table 3 shows', 'GPT-4 and 3D', '2nd place', 'on 5 June', '2019–2023', '2024-01-05']) assert.strictEqual(left(s), 0, s);
});

test('journal, volume, issue and pages, in the styles reference lists use', () => {
  const v = (ref) => of(extract(`## References\n\n${ref}`), 'citation')[0].venue;
  const want = { journal: 'Journal of Tests', volume: '8', issue: '1', pages: [44, 61] };
  assert.deepStrictEqual(v('Brandt, H. (2019). A title here. *Journal of Tests*, 8(1), 44–61.'), want);
  assert.deepStrictEqual(v('Brandt, H. (2019). A title here. *Journal of Tests, 8*(1), 44-61.'), want);
  assert.deepStrictEqual(v('H. Brandt, "A title here," *Journal of Tests*, vol. 8, no. 1, pp. 44–61, 2019.'), want);
  assert.deepStrictEqual(v('Brandt H. A title here. Journal of Tests. 2019;8(1):44-61.'), want);
  assert.deepStrictEqual(v('Brandt H. A title here. Journal of Tests. 2019;8(1):444-61.').pages, [444, 461]);
  assert.strictEqual(v('Brandt, H. (2019). A title here. *Journal of Tests*, 264, 110500.'), null, 'an article number is not a page range');
});
