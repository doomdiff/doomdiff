'use strict';
// Totals and means stated in sentences. Every line in FINE is true, or cannot be shown
// to be false, and is written to tempt the check into adding up the wrong things: calling
// one of them wrong is the worst thing it could do. Several were false accusations in
// 0.1.1 or in drafts of this version.
const test = require('node:test');
const assert = require('node:assert');
const { extract } = require('../src/text/extract');
const { checkNumbers } = require('../src/text/numbers');
const { inlineText } = require('../src/text/report');

const lines = (s) => s.trim().split('\n');
const FINE = lines(`
Phases 1, 2 and 3, for a total of 12 weeks.
Grades 7, 8 and 9, a total of 266 students.
Groups 4, 5 and 6, with a mean of 48.
The sites have 12, 18 and 24 rooms, with an average of 20 desks.
Batch sizes of 8, 16 and 32, with an average of 20 seconds.
At doses of 5, 10 and 20 mg, a mean of 48% responded.
At 5, 10 and 20 mg, an average of 12 patients improved.
We tested 5, 10 and 20 threads, with a mean of 48 ms.
Scores of 40%, 60% and 90%, a mean of 71%.
Classes scored 50, 49 and 49, a weighted mean of 49.6.
Scores were 50, 49 and 49, a mean of 49.
Scores were 50, 49 and 49, a mean of 49.3.
Times were 12, 18 and 24 ms, a geometric mean of 17.3 ms.
Times were 12, 18 and 24 ms, an average of 17.3 ms.
Times were 2, 4 and 9 ms, an average of 4 ms.
Runs took 12, 18 and 24 ms, a mean of 20 ms over 5 runs.
Runs took 12, 18 and 24 ms, a mean of 20 ms per batch.
We ran it 3 times on 4 machines, an average of 20 ms.
The team won 12, drew 18 and lost 24, a total of 54.
In 2021, 2022 and 2023, a total of 150 cases.
On 3, 4 and 5 May, a total of 40 people came.
He is 5 feet 10 inches and weighs 160 pounds, an average of 20 more than his peers.
Prices were $10, $20 and $30, an average of $20.
Rooms 12, 18 and 24, a total of 90 beds.
A total of 150 participants (75 men and 75 women) took part.
A total of 150 participants (50%, 30% and 20%) took part.
A total of 266 students: 100 from grade 7, 110 from grade 8, 30 from grade 9 and 26 from grade 10.
A total of 12 weeks (phases 1, 2 and 3).
The mean of 12, 18 and 24 is 18.
The average of 80 and 90 is 85.
The sum of 3, 4 and 5 is 12.
The average of 5 and 10 minute runs was 48 ms.
The total of 3 runs and 4 tests was 90 minutes.
Three packs of 3, 4 and 5 items, a total of 36.
Three runs took 12, 18 and 24 ms, a mean of 18 ms.
Sales were 3, 5 and 9 million, an average of 5.7 million.
Between 12, 18 and 24 people came, an average of 20.
Pages 12, 18 and 24, a total of 9 errors.
Ports 80, 443 and 8080, a total of 3.
Options 80, 443 and 8080, a total of 3.
It supports 8, 16 and 32 bits, a total of 3 modes.
It supports 8, 16 and 32 bits, a total of 3.
Resolutions of 480, 720 and 1080, a total of 3.
Temperatures of 5, 10 and 20 °C, with a mean of 48.
Laps of 60, 62 and 64 seconds, averaging 62 seconds.
Scores of 60, 62 and 64, averaging 71 last year.
They scored 60, 62 and 64, a mean of 71 for the season.
Teams of 60, 62 and 64, averaging 3 wins.
Between them, 12, 18 and 24 votes, or 60 in total with postal votes.
12, 18 and 24 votes, 54 in all.
There were 12 and 18 votes, or 40% in total.
Files a.ts (12 lines), b.ts (18 lines) and c.ts (24 lines), a total of 54 lines.
Magnitudes 5.1, 6.2 and 7.3 quakes, a total of 9.
At 12, 18 and 24 months, a mean of 48 was seen.
After 12, 18 and 24 months, a mean of 48 was seen.
Children aged 7, 9 and 12, a total of 90.
Trains leave at 12, 18 and 24 past, a total of 90 a day.
Channels 12, 18 and 24, averaging 90 viewers.
Bus 12, 18 and 24, averaging 90 viewers.
It fits 12, 18 and 24 inch wheels, a total of 3 sizes.
Doses were 5, 10 and 20, with a mean of 48 responding.
Lengths 5, 10 and 20, with an average of 48 seen.
Solution: The straight average of 80 and 90 is 85, the mean of the two class means.
The base takes 3 git calls, the diff takes 4, and scope adds 2, for a total of 9.
`);
const WRONG = lines(`
50, 49 and 49, for a total of 150.
The mean of 12, 18 and 24 is 20.
The sum of 3, 4 and 5 is 13.
We scored 50, 49 and 49, or 150 in total.
The average of 12, 18 and 24 is 20.
`);
// Wrong too, but in forms never met in a real document: shown, not accused.
const SHOWN = lines(`
12 ms, 18 ms and 24 ms, a mean of 20.
12 ms, 18 ms and 24 ms, a mean of 20 ms.
Three classes had 50, 49 and 49 pupils, a total of 150.
Three runs took 12, 18 and 24 ms, a mean of 20 ms.
A total of 150 pupils (50, 49 and 49) took part.
It took 12, 18 and 24 seconds, averaging 20 seconds.
Scores were 50, 49 and 49 (mean 48).
Scores were 50, 49 and 49 (mean = 48).
An average of 48 (50, 49 and 49).
Scores were 50, 49 and 49, with an average of 48.
Lunch was $12.50 and dinner $30, a total of $45.
12 ms, 18 ms and 24 ms, 20 ms on average.
The scores 50, 49 and 49 add up to 150.
Fees were 2%, 3% and 4%, an average of 6%.
`);

test('no true sentence is called wrong', () => {
  assert.ok(FINE.length > 60);
  for (const t of FINE) assert.deepStrictEqual(checkNumbers(extract(t)).findings.map((f) => f.correct), [], t);
});

test('wrong totals and means in plain lists are caught', () => {
  for (const t of WRONG) assert.strictEqual(checkNumbers(extract(t)).findings.length, 1, t);
  const [f] = checkNumbers(extract('The mean of 12, 18 and 24 is 20.')).findings;
  assert.deepStrictEqual([f.label, f.stated, f.correct, f.why], ['arithmetic drift', '20', '18', 'the mean of 12, 18, 24']);
  assert.strictEqual(checkNumbers(extract('The mean of 50, 49\nand 49 is\n48.')).findings.length, 1, 'wrapped over lines');
});

test('forms never met in a real document accuse nobody, and always show the closest reading', () => {
  assert.ok(SHOWN.length >= 12);
  for (const t of SHOWN) {
    const r = checkNumbers(extract(t));
    assert.deepStrictEqual(r.findings, [], t);
    assert.strictEqual(r.notChecked.filter((n) => n.closest).length, 1, t);
  }
  const [n] = checkNumbers(extract('12 ms, 18 ms and 24 ms, a mean of 20')).notChecked;
  assert.deepStrictEqual([n.quote, n.closest], ['12 ms, 18 ms and 24 ms, a mean of 20', 'mean of 12, 18, 24 = 18']);
  assert.strictEqual(checkNumbers(extract('Scores were 50, 49 and 49, a mean of 49.3.')).checked.length, 1, 'a right one still counts as checked');
});

test('a right one counts as checked, and the hook spells out a wrong one without wording', () => {
  assert.strictEqual(checkNumbers(extract('The straight average of 80 and 90 is 85, the mean of the two class means.')).checked.length, 1);
  const said = inlineText('Zebras: the mean of 12, 18 and 24 is 20.');
  assert.strictEqual(said.wrong, '1 arithmetic drift: mean of 12, 18, 24 = 20, should be 18');
  assert.ok(!/zebra/i.test(JSON.stringify(said)));
});

test('a long text made of nothing but such claims stays fast', () => {
  const t = performance.now();
  extract('12, 18 and 24, a total of 5 (3, 4 '.repeat(1000));
  // Code blocks become blank space, a lot of it.
  extract(`Before.\n\n\`\`\`\n${'    const x = call(y);\n'.repeat(8000)}\`\`\`\n\nScores were 50, 49 and 49 (mean 49.3).`);
  extract(`a ${' '.repeat(100000)} b`);
  assert.ok(performance.now() - t < 5000);
});
