'use strict';
// What is printed beside a citation that nearly matches: the closest real paper, what
// differs, and nothing cut off. It is evidence for the reader and decides nothing.
const test = require('node:test');
const assert = require('node:assert');
const { checkText, renderReport } = require('../src/text/report');
const { differences } = require('../src/text/citations');

const reply = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers });
const paper = (DOI, title, families, year) => ({ DOI, title: [title], author: families.map((family) => ({ family })), issued: { 'date-parts': [[year]] }, 'container-title': ['Tests'] });
// The real case: for the altered title, Crossref's results held both of these.
const REAL = paper('10.1002/wps.20311', 'Understanding the burnout experience: recent research and its implications for psychiatry', ['Maslach', 'Leiter'], 2016);
const UNRELATED = paper('10.1037/0022-3514.53.1.1', 'New directions in behavioral process research: Implications for social psychology', ['Jacoby', 'Jaccard', 'Kuss'], 1987);
const check = (reference, items, more = {}) => checkText(`## References\n\n${reference}\n`, { gaps: {}, retryWait: 1, fetch: async (u) => (/\/handles\//.test(u) ? reply({ responseCode: 1 }) : /works\?/.test(u) ? reply({ message: { items } }) : reply({ message: REAL })), ...more });
const ALTERED = 'Understanding burnout experiences: new research and implications for psychology';

test('the closest paper is chosen by title, authors and year together, not by title alone', async () => {
  const r = await check(`Maslach, C., & Leiter, M. P. (2011). ${ALTERED}. Some Press.`, [UNRELATED, REAL]);
  assert.deepStrictEqual(r.wrong, []);
  assert.match(r.notChecked[0].got, /^"Understanding the burnout experience.*Maslach, Leiter, 2016, Tests, DOI 10\.1002\/wps\.20311$/);
});

test('an unrelated paper is not shown at all', async () => {
  const r = await check(`Maslach, C., & Leiter, M. P. (2011). ${ALTERED}. Some Press.`, [UNRELATED]);
  assert.strictEqual(r.notChecked[0].lookup, 'not found');
  assert.deepStrictEqual([r.notChecked[0].got, r.notChecked[0].differs], [undefined, undefined]);
  assert.ok(!/Jacoby|closest/.test(renderReport(r)));
});

test('what differs is said, part by part', () => {
  const record = { title: REAL.title[0], fullTitle: REAL.title[0], authors: ['Maslach', 'Leiter'], given: [], years: [2016], year: 2016 };
  const say = (title, authors, year) => differences({ title, authors, year }, record);
  assert.strictEqual(say(REAL.title[0].replace('psychiatry', 'psychology'), 'Maslach, C., & Leiter, M. P.', 2011), 'title ("psychology", not "psychiatry"); year (2011, not 2016)');
  assert.strictEqual(say(ALTERED, 'Maslach, C., & Leiter, M. P.', 2016), 'title ("experiences: new", not "experience: recent"; "psychology", not "psychiatry")');
  assert.strictEqual(say('Understanding the burnout experience', 'Maslach, C., et al.', 2016), 'title (leaves out "recent research and its implications for psychiatry")');
  assert.strictEqual(say(`${REAL.title[0]} worldwide`, 'Maslach, C.', 2016), 'title ("worldwide" is not in it)');
  assert.strictEqual(say(REAL.title[0], 'Maslach, C., & Harrow, T.', 2016), 'author ("Harrow", not "Leiter")');
  assert.strictEqual(say(REAL.title[0].toUpperCase(), 'Maslach, C. & Leiter, M.', 2016), null, 'capitals are not a difference');
});

test('the reason names the author or the year, whichever it is', async () => {
  for (const [who, year, says, differs] of [
    ['Maslach, C., & Leiter, M. P.', 2011, 'Crossref has this title, but with a different year', 'year (2011, not 2016)'],
    ['Harrow, T.', 2016, 'Crossref has this title, but with different authors', 'author ("Harrow", not "Maslach, Leiter")'],
    ['Harrow, T.', 2011, 'Crossref has this title, but with different authors and a different year', 'author ("Harrow", not "Maslach, Leiter"); year (2011, not 2016)'],
  ]) {
    const [n] = (await check(`${who} (${year}). ${REAL.title[0]}. Some Press.`, [REAL])).notChecked;
    assert.deepStrictEqual([n.reason, n.differs], [says, differs]);
  }
  const [n] = (await check(`Maslach, C., & Leiter, M. P. (2011). ${REAL.title[0]}. https://doi.org/10.1002/wps.20311`, [])).notChecked;
  assert.deepStrictEqual([n.reason, n.differs], ['DOI 10.1002/wps.20311: the year is 5 years off', 'year (2011, not 2016)']);
});

test('nothing that matters is cut: the whole citation, the whole closest paper, the DOI', async () => {
  const reference = `Maslach, C., & Leiter, M. P. (2016). ${ALTERED}. *World Psychiatry*, 15(2), 103–111. https://doi.org/10.1002/wps.20311`;
  const out = renderReport(await check(reference, [REAL]));
  assert.ok(out.includes(reference));
  assert.match(out, /closest: "Understanding the burnout experience: recent research and its implications for psychiatry", Maslach, Leiter, 2016, Tests\n/);
  assert.match(out, /differs: title \("experiences: new", not "experience: recent"; "psychology", not "psychiatry"\)/);
  // A reference of absurd length loses its middle, not its end.
  const long = `Maslach, C., & Leiter, M. P. (2016). ${ALTERED}. ${'Volume of collected papers, '.repeat(20)}https://doi.org/10.1002/wps.20311`;
  assert.match(renderReport(await check(long, [REAL])), / … .*https:\/\/doi\.org\/10\.1002\/wps\.20311\n/);
});

test('a 429 is tried once more, and only then reported as failed', async () => {
  const reference = `Maslach, C., & Leiter, M. P. (2016). ${REAL.title[0]}. Some Press.`;
  const run = async (refusals) => { let n = 0; const r = await check(reference, [], { fetch: async () => (n++ < refusals ? reply({}, 429, { 'retry-after': '0' }) : reply({ message: { items: [REAL] } })) }); return { r, n }; };
  const once = await run(1);
  assert.deepStrictEqual([once.n, once.r.clean.citations, once.r.notChecked.length], [2, 1, 0]);
  const always = await run(99);
  assert.strictEqual(always.n, 2, 'one retry, not more');
  assert.deepStrictEqual([always.r.wrong, always.r.notChecked.map((x) => [x.lookup, x.canChange, x.reason])], [[], [['failed', true, 'Crossref refused, twice, because of too many requests (429), rerun may resolve this']]]);
});

test('it waits as long as the service asks, up to a limit', async () => {
  const waits = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => { waits.push(ms); return real(f, Math.min(ms, 5), ...a); };
  try {
    for (const asked of ['3', '600', '']) await check(`Maslach, C. (2016). ${REAL.title[0]}. Some Press.`, [], { retryWait: 2000, searchTimeout: 60001, fetch: async () => reply({}, 429, { 'retry-after': asked }) });
  } finally { globalThis.setTimeout = real; }
  assert.deepStrictEqual(waits.filter((w) => w >= 2000 && w !== 60001), [3000, 10000, 2000]);
});
