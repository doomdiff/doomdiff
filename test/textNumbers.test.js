'use strict';
// The number checks. False alarms matter as much as misses, so true statements
// are tested as hard as false ones. Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { extract } = require('../src/text/extract');
const { checkNumbers } = require('../src/text/numbers');

const check = (text) => checkNumbers(extract(text));
const fixture = (n) => check(fs.readFileSync(path.join(__dirname, 'fixtures', `${n}.md`), 'utf8'));
const wrong = (text) => check(text).findings.map((f) => [f.label, f.stated, f.correct]);

test('fixtures: the clean one is clean, the broken ones are caught with what is correct', () => {
  assert.deepStrictEqual(fixture('clean').findings, []);
  assert.strictEqual(fixture('clean').checked.length, 6);
  assert.deepStrictEqual(fixture('fabricated').findings, [{ label: 'arithmetic drift', line: 5, quote: '128 + 94 = 232', stated: '232', correct: '222', why: null }]);
  assert.deepStrictEqual(fixture('mixed').findings.map((f) => [f.line, f.label, f.stated, f.correct]), [
    [14, 'percentage base error', '20%', '25% increase'],
    [17, 'unit mismatch', '305 km', '5.3 km'],
    [31, 'total mismatch', '1,010', '1,000'],
  ]);
});

test('arithmetic drift', () => {
  assert.deepStrictEqual(wrong('0.1 + 0.2 = 0.4'), [['arithmetic drift', '0.4', '0.3']]);
  assert.deepStrictEqual(wrong('2 + 3 x 4 = 20'), [['arithmetic drift', '20', '14']]);
  assert.deepStrictEqual(wrong('$1.25 + $2.50 = $3.76'), [['arithmetic drift', '$3.76', '$3.75']]);
  assert.deepStrictEqual(wrong('15% of 200 = 40'), [['arithmetic drift', '40', '30']]);
  assert.deepStrictEqual(wrong('up 50% from 80 to 100'), [['arithmetic drift', '50%', '25% increase']]);
  assert.deepStrictEqual(wrong('fell from 80 to 100, a 25% drop'), [['arithmetic drift', '25% decrease', '25% increase']]);
  // Past what a float can hold: it would read 9007199254740993 as ...992.
  assert.strictEqual(check('9007199254740993 + 1 = 9007199254740994').checked.length, 1);
  assert.deepStrictEqual(wrong('9007199254740992 + 1 = 9007199254740992'), [['arithmetic drift', '9007199254740992', '9,007,199,254,740,993']]);
});

test('percentage base error', () => {
  assert.deepStrictEqual(wrong('from 80 to 100, a 20% increase'), [['percentage base error', '20%', '25% increase']]);
  assert.deepStrictEqual(wrong('from 50 to 40, a 25% drop'), [['percentage base error', '25%', '20% decrease']]);
  assert.deepStrictEqual(wrong('from 40% to 50%, a 10% increase'), [['percentage base error', '10%', '10 percentage points, or a 25% increase']]);
  assert.deepStrictEqual(wrong('20 of 100 (25%)'), [['percentage base error', '25%', '20%']]);
});

test('unit mismatch', () => {
  assert.deepStrictEqual(wrong('2h + 30m = 32h'), [['unit mismatch', '32 h', '2.5 h']]);
  assert.deepStrictEqual(wrong('500 x 10 ms = 5000 seconds'), [['unit mismatch', '5000 seconds', '5 seconds']]);
  assert.deepStrictEqual(wrong('5 kg + 3 km = 8 kg'), [['unit mismatch', '8 kg', 'no single answer']]);
});

test('total mismatch, and totals that are not sums', () => {
  const t = (h, rows, total) => check(`| a | ${h} |\n|---|---|\n${rows.map((r, i) => `| r${i} | ${r} |`).join('\n')}\n| Total | ${total} |`);
  assert.deepStrictEqual(t('Cost', ['$10.50', '$20.25'], '$30.85').findings.map((f) => [f.label, f.stated, f.correct, f.line]), [['total mismatch', '$30.85', '$30.75', 5]]);
  assert.strictEqual(t('Cost', ['$10.50', '$20.25'], '$30.75').checked.length, 1);
  for (const [h, rows, total] of [['Share', ['33.3%', '33.3%', '33.3%'], '100%'], ['Conversion', ['2%', '4%'], '3%'], ['Avg price', ['10', '20'], '55'], ['Score', ['7', '9'], '8'], ['Cost ($M)', ['1.2', '3.4', '2.1'], '6.8'], ['Users', ['10', 'unknown'], '25']]) {
    const r = t(h, rows, total);
    assert.deepStrictEqual(r.findings, [], h);
    assert.strictEqual(r.notChecked.length, 1, `${h}: must be listed with a reason`);
  }
});

test('ISBN check digits', () => {
  for (const s of ['ISBN 978-0-262-03384-8', 'ISBN 0-8044-2957-X', 'ISBN 1558607013']) assert.deepStrictEqual([wrong(s), check(s).checked.length], [[], 1], s);
  assert.deepStrictEqual(wrong('ISBN 978-0-262-03384-7'), [['invalid ISBN', 'check digit 7', 'check digit 8 for 978026203384']]);
  assert.deepStrictEqual(wrong('ISBN 0-8044-2957-1'), [['invalid ISBN', 'check digit 1', 'check digit X for 080442957']]);
});

test('true statements are never called wrong, and never vanish', () => {
  for (const s of ['0.1 + 0.2 = 0.3', '3.3 x 3 = 10', '500 * 10ms = 5 seconds', '4/5 = 80%', '250 x 40% = 100', '10 / 3 = 3.33', '33% of 300 = 100', '15% of 130 = 20 users', '1920 x 1080 = 1080p', '1024 x 768 = 4:3',
    '40% of 250 is 3 times more', '50% of 100 or 200 users', '$1.2M + $0.3M = $1.6M', '33% + 33% + 33% = 100%', '2h + 30m = 2.5h', '1 GB + 24 MB = 1048 MB', '128 * 8 KiB = 1 MiB', '60 km/h x 30 min = 30 km',
    'from 1.2 million to 1.5 million, a 23% rise', 'up about 30% from 80 to 105', '10K users + 5K users = 15K users', '100 + 10% = 110', '3 apples + 4 oranges = 7 fruit', '7 days x 24 = 168 hours', '5 weeks x 5 = 25 days',
    '1980 + 20 ≈ 2,000', '3 + 1 = 4x faster', '1,5 + 2,5 = 4', '0x88 = 136', '4i * 2i = -8', '$5 + €5 = $11', '1/0 = 0', 'from 0 to 50, a 100% increase', 'Pages 10-20 = 11 pages']) {
    const e = extract(s);
    const r = checkNumbers(e);
    assert.deepStrictEqual(r.findings, [], s);
    assert.ok(r.checked.length + r.notChecked.length + e.skipped.length > 0, `${s}: vanished`);
  }
});

// True by construction: hidden exact values, printed the way people round them.
// Seeded, so a failure repeats.
test('20,000 generated true statements: none called wrong', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const str = (n, k) => { const s = String(n < 0 ? -n : n).padStart(k + 1, '0'); return (n < 0 ? '-' : '') + s.slice(0, s.length - k).replace(/\B(?=(\d{3})+$)/g, ',') + (k ? `.${s.slice(-k)}` : ''); };
  const round = (n, d) => Math.floor((2 * n + d) / (2 * d)); // positive integers only
  const make = [
    () => { const k = rnd(3); const a = 1 + rnd(1e6); const b = 1 + rnd(1e6); return `${str(a, k)} + ${str(b, k)} = ${str(a + b, k)}`; },
    () => { const k = rnd(3); const a = 1 + rnd(1e6); const b = 1 + rnd(1e6); return `${str(a, k)} - ${str(b, k)} = ${str(a - b, k)}`; },
    () => { const a = 1 + rnd(9999); const b = 1 + rnd(999); return `${str(a, 1)} x ${b} = ${str(round(a * b, 10), 0)}`; },
    () => { const a = 1 + rnd(1e5); const b = 1 + rnd(999); return `${str(a, 0)} / ${b} = ${str(round(a * 100, b), 2)}`; },
    () => { const p = 1 + rnd(99); const y = 1 + rnd(1e5); return `${p}% of ${str(y, 0)} = ${str(round(p * y, 100), 0)}`; },
    () => { const y = 2 + rnd(5000); const z = 1 + rnd(y); return `${z} of ${y} (${str(round(z * 1000, y), 1)}%)`; },
    () => { const a = 1 + rnd(1e5); const b = 1 + rnd(1e5); return `from ${str(a, 0)} to ${str(b, 0)}, a ${str(round(Math.abs(b - a) * 100, a), 0)}% ${b >= a ? 'increase' : 'decrease'}`; },
    // Millions rounded to one decimal; the total rounded from the hidden sum.
    () => { const a = 1e5 + rnd(9e7); const b = 1e5 + rnd(9e7); return `$${str(round(a, 1e5), 1)} million + $${str(round(b, 1e5), 1)} million = $${str(round(a + b, 1e5), 1)} million`; },
    () => { const v = Array.from({ length: 3 + rnd(6) }, () => 1 + rnd(9999)); const s = v.reduce((x, y) => x + y); return `| a | Share |\n|---|---|\n${v.map((x) => `| r | ${str(round(x * 1000, s), 1)}% |`).join('\n')}\n| Total | 100% |`; },
  ];
  for (let i = 0; i < 20000; i++) {
    const s = make[i % make.length]();
    const r = check(s);
    assert.deepStrictEqual(r.findings, [], s);
    assert.ok(r.checked.length + r.notChecked.length > 0, `${s}: vanished`);
  }
});

test('leftover figures reach the not-checked list', () => {
  const r = check('Sales rose 30% and 17% of 900 customers replied.');
  assert.deepStrictEqual(r.notChecked.map((n) => n.reason), ['states a percentage of an amount, but no result', 'figure with no calculation stated']);
});

test('mean and median rows', () => {
  const t = (label, rows, stated, head = 'Hours') => check(`| a | ${head} |\n|---|---|\n${rows.map((r) => `| r | ${r} |`).join('\n')}\n| **${label}** | **${stated}** |`);
  assert.deepStrictEqual(t('Mean', [50, 49, 49], 48).findings.map((f) => [f.label, f.stated, f.correct]), [['arithmetic drift', '48', 'about 49.3']]);
  for (const [l, rows, s] of [['Mean', [26, 28, 24], 26], ['Average', [11, 12, 14], 12], ['Median', [1, 9, 2], 2]]) assert.strictEqual(t(l, rows, s).checked.length, 1, l);
  assert.deepStrictEqual(t('Mean', ['10%', '20%'], '19%').findings, [], 'may be weighted');
  assert.strictEqual(t('Mean', ['10%', '20%'], '35%').findings.length, 1, 'no average can be above every figure');
  const both = check('| a | Hours |\n|---|---|\n| b | 10 |\n| c | 20 |\n| Total | 30 |\n| Mean | 18 |');
  assert.deepStrictEqual([both.checked.length, both.findings.map((f) => f.correct)], [1, ['15']]);
});

test('price times quantity, and the line that adds them up', () => {
  assert.deepStrictEqual(wrong('320 kg recoverable at $16/kg = $5,210'), [['arithmetic drift', '$5,210', '$5,120']]);
  assert.deepStrictEqual(wrong('12 chairs at $40 each = $500'), [['arithmetic drift', '$500', '$480']]);
  for (const s of ['110 kg recoverable at $33/kg = $3,630', '12 chairs at $40 each is $480', '$33/kg x 110 kg = $3,630', '5 tonnes at $2/kg = $10,000', '60 departures a year, which at a conservative replacement cost of $25,000 per departure is $1.5 million']) assert.deepStrictEqual([wrong(s), check(s).checked.length], [[], 1], s);
  for (const s of ['3 kg at $5 per box = $15', '10 kg at $5/kg = $50 + tax', '100 hours at $50/hour is $5,000 per week']) assert.deepStrictEqual([wrong(s), check(s).checked.length], [[], 0], s);
  const list = '- Nickel: 320 kg at $16/kg = $5,120\n- Cobalt: 110 kg at $33/kg = $3,630\n- Total value: ';
  assert.deepStrictEqual(wrong(`${list}$8,950 per tonne`), [['total mismatch', '$8,950', '$8,750']]);
  assert.deepStrictEqual(wrong(`${list}$8,750 per tonne`), []);
  assert.deepStrictEqual(wrong('- Rent: $500\n- Food: $300\n- Total: $900'), [['total mismatch', '$900', '$800']]);
  assert.deepStrictEqual(wrong('- Speed: 50\n- Size: 30\n- Total users: 900'), [], 'not a sum of the lines above');
});
