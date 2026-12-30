'use strict';
// Recomputes the arithmetic a document states. Offline, no model calls. All
// maths is on exact fractions (BigInt), never floating point, so 0.1 + 0.2 is
// 0.3 here.
//
// A finding means the stated figure cannot follow from the figures beside it.
// Rounding is not an error: "$1.2M + $0.3M = $1.6M" can be right once rounded, so
// it is listed as not checked, not as wrong. Whatever cannot be recomputed is
// listed with a reason; nothing is dropped.

const ZERO = { n: 0n, d: 1n };
const gcd = (a, b) => { a = a < 0n ? -a : a; while (b) [a, b] = [b, a % b]; return a || 1n; };
const frac = (n, d = 1n) => { if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return { n: n / g, d: d / g }; };
const plus = (a, b) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const minus = (a, b) => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const times = (a, b) => frac(a.n * b.n, a.d * b.d);
const over = (a, b) => frac(a.n * b.d, a.d * b.n);
const cmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
const abs = (a) => (a.n < 0n ? { n: -a.n, d: a.d } : a);
const ten = (k) => (k >= 0 ? { n: 10n ** BigInt(k), d: 1n } : { n: 1n, d: 10n ** BigInt(-k) });
const HUNDRED = { n: 100n, d: 1n };
const dec = (s) => { const [i, f = ''] = s.replace('-', '').split('.'); const n = BigInt(i + f); return frac(s[0] === '-' ? -n : n, 10n ** BigInt(f.length)); };
const places = (s) => (s.split('.')[1] || '').length;

function show(x, { currency = '', suffix = '', min = 0, max = 4 } = {}) {
  let { n, d } = x;
  const neg = n < 0n;
  if (neg) n = -n;
  let k = min;
  while (k < max && (n * 10n ** BigInt(k)) % d) k++;
  const scaled = n * 10n ** BigInt(k);
  const exact = scaled % d === 0n;
  const r = String((scaled * 2n + d) / (d * 2n)).padStart(k + 1, '0');
  const whole = r.slice(0, r.length - k).replace(/\B(?=(\d{3})+$)/g, ',');
  return `${exact ? '' : 'about '}${neg ? '-' : ''}${currency || ''}${whole}${k ? `.${r.slice(-k)}` : ''}${suffix}`;
}

// --- units ------------------------------------------------------------------

const UNITS = new Map();
const unit = (family, factor, names) => { for (const n of names.split(' ')) UNITS.set(n, { family, factor: dec(factor) }); };
unit('length', '0.001', 'mm'); unit('length', '0.01', 'cm'); unit('length', '1', 'metre metres meter meters'); unit('length', '1000', 'km');
unit('length', '0.0254', 'inch inches'); unit('length', '0.3048', 'ft foot feet'); unit('length', '0.9144', 'yard yards'); unit('length', '1609.344', 'mi mile miles');
unit('mass', '0.001', 'mg'); unit('mass', '1', 'g gram grams'); unit('mass', '1000', 'kg kilogram kilograms'); unit('mass', '1000000', 'tonne tonnes');
unit('mass', '453.59237', 'lb lbs'); unit('mass', '28.349523125', 'oz');
unit('time', '0.001', 'ms'); unit('time', '1', 's sec secs second seconds'); unit('time', '60', 'min mins minute minutes'); unit('time', '3600', 'h hr hrs hour hours');
unit('time', '86400', 'day days'); unit('time', '604800', 'week weeks');
unit('calendar', '1', 'month months'); unit('calendar', '12', 'year years');
unit('volume', '0.001', 'ml'); unit('volume', '1', 'l litre litres liter liters');
for (const [i, n] of ['b byte bytes', 'kb', 'mb', 'gb', 'tb'].entries()) unit('data', String(1000 ** i), n);
for (const [i, n] of ['kib', 'mib', 'gib', 'tib'].entries()) unit('data', String(1024 ** (i + 1)), n);

const BIG = { k: 3, K: 3, M: 6, m: 6, B: 9, b: 9 };

// A quantity as a fraction, with what is known about its unit and rounding.
function read(q, inTime = false) {
  let scale = q.scale;
  let u = q.unit;
  // "10K users", "1.2m users": a multiplier. "5 m" alone is metres or minutes.
  const big = /^([kKMBmb])(?:\s+(.+))?$/.exec(u || '');
  if (big && (big[2] || /[kKMB]/.test(big[1]))) { scale = BIG[big[1]]; u = big[2] || null; }
  let known = u ? UNITS.get(u.toLowerCase()) || null : null;
  if (u === 'm') known = inTime ? { family: 'time', factor: dec('60') } : { family: 'length', factor: dec('1') };
  const step = times(ten(-places(q.value)), ten(scale));
  return {
    v: times(dec(q.value), ten(scale)), step, half: over(step, { n: 2n, d: 1n }), places: places(q.value), scale,
    fuzzy: scale > 0 || q.percent, percent: q.percent, currency: q.currency, unit: u, known, compound: !!u && /[/²³]/.test(u),
  };
}

// The step a deliberately rounded number is given to: 2,000 -> 1,000.
const roundStep = (r) => { if (r.places || r.v.n === 0n) return r.step; let s = r.step; const n = over(r.v, r.step).n; let x = n < 0n ? -n : n; while (x % 10n === 0n) { x /= 10n; s = times(s, ten(1)); } return s; };
const within = (a, b, step) => cmp(abs(minus(a, b)), step) < 0;
const SOFT = /\b(?:about|around|roughly|approximately|nearly|almost|over)\b|[≈~]/i;
const soften = (e) => !!e.hedged || SOFT.test(e.quote);

// --- equations --------------------------------------------------------------

// Low and high ends of each operand, so rounded figures are treated as ranges.
function evaluate(vals, ops) {
  const v = vals.slice();
  const o = ops.slice();
  for (let i = 0; i < o.length;) {
    if (o[i] === '*' || o[i] === '/') {
      const [a, b] = [v[i], v[i + 1]];
      if (o[i] === '/' && b.lo.n <= 0n && b.hi.n >= 0n) return null;
      const f = o[i] === '*' ? times : over;
      const ends = [f(a.lo, b.lo), f(a.lo, b.hi), f(a.hi, b.lo), f(a.hi, b.hi)].sort(cmp);
      v.splice(i, 2, { x: f(a.x, b.x), lo: ends[0], hi: ends[3] });
      o.splice(i, 1);
    } else i++;
  }
  return v.slice(1).reduce((a, b, i) => (o[i] === '+' ? { x: plus(a.x, b.x), lo: plus(a.lo, b.lo), hi: plus(a.hi, b.hi) } : { x: minus(a.x, b.x), lo: minus(a.lo, b.hi), hi: minus(a.hi, b.lo) }), v[0]);
}

const withUnit = (q) => q.raw + (q.unit && !q.raw.endsWith(q.unit) ? ` ${q.unit}` : '');

function equation(e) {
  const units = [...e.operands, e.result].map((q) => q.unit).filter(Boolean);
  const inTime = units.some((u) => (UNITS.get(u.toLowerCase()) || {}).family === 'time');
  const A = e.operands.map((q) => read(q, inTime));
  const R = read(e.result, inTime);
  const adds = e.ops.every((o) => o === '+' || o === '-');
  const muls = e.ops.every((o) => o === '*' || o === '/');
  const soft = e.approx || soften(e);
  const style = { currency: R.currency || (adds && A.find((a) => a.currency) || {}).currency, suffix: R.percent ? '%' : R.unit ? ` ${R.unit}` : '' };
  const no = (why) => ({ not: why });
  const wrong = (label, correct, why) => ({ label, stated: e.result.raw + (R.unit && !e.result.raw.includes(R.unit) ? ` ${R.unit}` : ''), correct, why });

  const money = new Set([...A, R].map((a) => a.currency).filter(Boolean));
  if (money.size > 1) return no('mixes currencies, and no exchange rate is given');
  if ([...A, R].some((a) => a.compound)) return no('uses a rate or a compound unit');

  // Percentages: added as they are, or used as a fraction in a product.
  const pct = A.filter((a) => a.percent).length;
  const asPart = !adds;
  if (adds && pct && pct < A.length) return no('adds a percentage to an amount, which can be read two ways');

  const naive = A.map((a) => a.v);
  let factor = null; // what one stated result unit is worth
  let convert = A.map(() => null);
  const known = [...A, R].filter((a) => a.known);
  const families = new Set(known.map((a) => a.known.family));
  const names = new Set(known.map((a) => a.unit.toLowerCase().replace(/s$/, '')));
  if (names.size > 1) {
    if (adds) {
      if (families.size > 1) return wrong('unit mismatch', 'no single answer', `${[...names].join(' and ')} cannot be added together`);
      if ([...A, R].some((a) => !a.known && a.unit)) return no('mixes units doomdiff does not know');
      const base = A.find((a) => a.known);
      convert = A.map((a) => (a.known || base.known).factor);
      factor = (R.known || base.known).factor;
      if (!R.known) style.suffix = ` ${base.unit}`;
    } else {
      const inUnits = A.filter((a) => a.known);
      if (muls && inUnits.length === 1 && e.ops.every((o) => o === '*') && R.known && families.size === 1) {
        // "7 days x 24 = 168 hours", "5 weeks x 5 = 25 days": the plain number can
        // be a rate (hours per day), so a bigger unit turning into a smaller one
        // is not an error doomdiff can prove.
        const raw = A.reduce((a, q) => times(a, q.v), { n: 1n, d: 1n });
        if (cmp(inUnits[0].known.factor, R.known.factor) > 0 && within(raw, R.v, R.step)) {
          return A.some((a) => !a.known && cmp(a.v, over(inUnits[0].known.factor, R.known.factor)) === 0) ? { ok: true } : no('one figure may be a rate, such as hours per day');
        }
        convert = A.map((a) => (a.known ? a.known.factor : null));
        factor = R.known.factor;
      } else return no('needs a unit conversion doomdiff does not do');
    }
  }

  const ends = A.map((a, i) => {
    let x = a.v; let h = a.fuzzy ? a.half : ZERO;
    if (asPart && a.percent) { x = over(x, HUNDRED); h = over(h, HUNDRED); }
    if (convert[i]) { x = times(x, convert[i]); h = times(h, convert[i]); }
    return { x, lo: minus(x, h), hi: plus(x, h) };
  });
  const got = evaluate(ends, e.ops);
  if (!got) return no('divides by zero, or by a figure too rounded to divide by');
  const per = factor || (asPart && R.percent ? { n: 1n, d: 100n } : { n: 1n, d: 1n });
  const value = over(got.x, per);
  const step = soft ? roundStep(R) : R.step;
  if (within(value, R.v, step)) return { ok: true };
  const correct = show(value, { ...style, max: Math.max(4, R.places + 1) });
  const SIGN = { '+': '+', '-': '−', '*': '×', '/': '÷' };
  const unsure = (not) => ({ not, closest: `${e.operands.map((q, i) => (i ? `${SIGN[e.ops[i - 1]]} ` : '') + withUnit(q)).join(' ')} = ${correct}` });

  // Data sizes come in thousands or in 1,024s; accept either.
  if (factor && families.has('data')) {
    const bin = (a) => (a && a.known && /ib$/i.test(a.unit) ? a.known.factor : a && a.known ? { n: 1024n ** BigInt(Math.round(Math.log(Number(a.known.factor.n)) / Math.log(1000))), d: 1n } : { n: 1n, d: 1n });
    const g = evaluate(A.map((a) => { const x = times(a.v, bin(a)); return { x, lo: x, hi: x }; }), e.ops);
    if (g && within(over(g.x, bin(R)), R.v, step)) return { ok: true };
  }
  if (factor) {
    const n = evaluate(naive.map((x) => ({ x, lo: x, hi: x })), e.ops);
    if (n && within(n.x, R.v, step)) return wrong('unit mismatch', correct, `${[...names].join(' and ')} were combined without converting`);
  }
  const top = plus(over(got.hi, per), R.half);
  const low = minus(over(got.lo, per), R.half);
  if (A.some((a) => a.fuzzy) && cmp(R.v, low) >= 0 && cmp(R.v, top) <= 0) return unsure('off by no more than the rounding of the figures shown');
  if (!R.scale && A.some((a) => a.scale) && A.every((a) => a.scale === A[0].scale) && adds && within(value, times(R.v, ten(A[0].scale)), ten(A[0].scale))) return unsure('the result leaves out "million" or similar');
  if (muls && !R.percent && within(times(value, HUNDRED), R.v, R.step)) return unsure('the result may be a percentage with no % sign');
  // The figures disagree, but perhaps only because of what the letters mean.
  if ([...A, R].some((a) => a.unit && !a.known && a.unit.length === 1)) return unsure('has letters that may be variables');
  if (e.resultWord && A.some((a) => a.unit)) return unsure('the result may be in a different unit');
  return wrong('arithmetic drift', correct, null);
}

const sumOf = (V) => V.reduce((a, b) => plus(a, b), ZERO);
const meanOf = (V) => over(sumOf(V), { n: BigInt(V.length), d: 1n });

// What doomdiff would have worked out, for a claim it declined to judge. Not a
// verdict: the reader decides. If some reading of the figures gives exactly what was
// stated, that one is shown; otherwise the plain one, all of them.
function closestReading(e, mean) {
  let Q = e.operands; let T = read(e.result);
  if (Q.length < 2 && e.every) return e.every.every(Boolean) ? closestReading({ ...e, operands: e.every, every: null }, mean) : null;
  if (Q.length < 2 || Q.length > 12 || new Set(Q.map((q) => q.currency)).size > 1 || new Set(Q.map((q) => q.percent)).size > 1) return null;
  const raws = Q.map((q) => q.raw);
  let word = '';
  if (new Set(Q.map((q) => q.scale)).size > 1) {
    // "3, 5 and 9 million": the word is said once, for all of them.
    const last = Q[Q.length - 1];
    if (Q.slice(0, -1).some((q) => q.scale) || e.result.scale !== last.scale) return null;
    word = (/[A-Za-z]+$/.exec(last.raw) || [''])[0];
    Q = Q.map((q) => ({ ...q, scale: 0 })); T = read({ ...e.result, scale: 0 });
  }
  const V = Q.map((q) => read(q).v);
  const style = { currency: Q[0].currency, suffix: Q[0].percent ? '%' : word ? ` ${word}` : '' };
  const all = Q.map((_, i) => i);
  const left = e.partial ? ', leaving out figures written as words or inside links and code' : '';
  const work = (ix) => (mean ? meanOf : sumOf)(ix.map((i) => V[i]));
  const say = (ix) => `${mean ? `mean of ${ix.map((i) => raws[i]).join(', ')}` : ix.map((i) => raws[i]).join(' + ')} = ${show(work(ix), { ...style, max: mean ? T.places + 1 : 4 })}${left}`;
  if (within(work(all), T.v, T.step)) return say(all);
  if (!mean && Q.length <= 4 && !style.currency && !style.suffix && cmp(V.reduce(times), T.v) === 0) return `${raws.join(' × ')} = ${show(T.v)}${left}`;
  // A run of neighbours: "12 files, 3 new, 4 renamed and 5 edited".
  for (let n = Q.length - 1; n >= 2; n--) for (let i = 0; i + n <= Q.length; i++) { const ix = all.slice(i, i + n); if (cmp(work(ix), T.v) === 0) return say(ix); }
  // "3 models on 4 datasets, for a total of 12"
  if (e.every && e.every.every(Boolean) && e.every.length > Q.length) { const r = closestReading({ ...e, operands: e.every, every: null }, mean); if (r) return r; }
  return e.weak ? null : say(all);
}

// "3 calls, 4, and 2, for a total of 10", said in words. Wrong only if nothing else
// could explain the total: not the product, not some of the figures (a subtotal, or
// one figure that contains the others), and not figures from earlier in the paragraph.
function statedTotal(e) {
  let r = judgeTotal(e);
  if (r.label && e.unproven) r = { not: 'states a total that is not what its figures add up to, in a form doomdiff does not call wrong' };
  return r.not ? { ...r, closest: closestReading(e, false) } : r;
}

// "12, 18 and 24 ms, a mean of 20". Wrong only if it is not the mean of the figures,
// nor of some of them, nor their median, nor another kind of mean.
function statedMean(e) {
  const no = (why) => ({ not: why, closest: closestReading(e, true) });
  if (e.doubt) return no('states a mean, but doomdiff cannot be sure what it is the mean of');
  const A = e.operands.map((q) => read(q)); const T = read(e.result);
  if (new Set([...A, T].map((a) => a.currency).filter(Boolean)).size > 1) return no('mixes currencies, and no exchange rate is given');
  const V = A.map((a) => a.v);
  const value = meanOf(V);
  if (within(value, T.v, soften(e) ? roundStep(T) : T.step)) return { ok: true };
  const slack = plus(T.half, A.reduce((h, a) => (cmp(a.half, h) > 0 ? a.half : h), ZERO));
  if (cmp(abs(minus(value, T.v)), slack) <= 0) return no('off by no more than the rounding of the figures shown');
  const sorted = V.slice().sort(cmp); const mid = sorted.length >> 1;
  if (cmp(sorted.length % 2 ? sorted[mid] : over(plus(sorted[mid - 1], sorted[mid]), { n: 2n, d: 1n }), T.v) === 0) return no('the stated mean is the median of the figures');
  const inside = cmp(T.v, sorted[0]) >= 0 && cmp(T.v, sorted[sorted.length - 1]) <= 0;
  if (T.percent && inside) return no('may be a weighted average');
  // No mean lies outside its figures. Far outside, it is about something else.
  const spread = minus(sorted[sorted.length - 1], sorted[0]); const tenth = over(abs(value), { n: 10n, d: 1n });
  const room = cmp(spread, tenth) > 0 ? spread : tenth;
  if (cmp(T.v, minus(sorted[0], room)) < 0 || cmp(T.v, plus(sorted[sorted.length - 1], room)) > 0) return no('the stated mean is too far from the figures to be about them');
  const num = (f) => Number(f.n) / Number(f.d);
  const near = (x) => Math.abs(x - num(T.v)) <= num(T.half) * 1.0001;
  if (inside && sorted[0].n > 0n && (near(Math.exp(V.reduce((a, v) => a + Math.log(num(v)), 0) / V.length)) || near(V.length / V.reduce((a, v) => a + 1 / num(v), 0)))) return no('may be a geometric or harmonic mean');
  const pool = [...V, ...e.earlier.map(dec)];
  if (pool.length > 14) return no('states a mean after too many figures to be sure which belong to it');
  for (let set = 1; set < 1 << pool.length; set++) {
    const some = pool.filter((_, i) => set & (1 << i));
    if (some.length > 1 && within(meanOf(some), T.v, T.step)) return no('the mean matches only some of the figures, or some from an earlier sentence');
  }
  if (e.unproven) return no('states a mean that is not the mean of its figures, in a form doomdiff does not call wrong');
  const unit = e.result.unit || (e.operands.find((q) => q.unit) || {}).unit;
  return { label: 'arithmetic drift', stated: e.result.raw, correct: show(value, { currency: T.currency || A[0].currency, suffix: T.percent ? '%' : unit ? ` ${unit}` : '', max: T.places + 1 }), why: `the mean of ${e.operands.map((q) => q.raw).join(', ')}` };
}

function judgeTotal(e) {
  if (e.doubt) return { not: 'states a total, but doomdiff cannot be sure what adds up to it' };
  const r = equation({ quote: '', operands: e.operands, ops: e.operands.slice(1).map(() => '+'), result: e.result, approx: false });
  if (!r.label) return r;
  const T = read(e.result).v;
  const V = e.operands.map((q) => read(q).v);
  const sum = sumOf(V);
  if (cmp(T, { n: BigInt(V.length), d: 1n }) === 0) return { not: 'the total may count the figures, not add them' };
  // A slip in adding lands near the sum. Far from it, the total is about something else.
  if (V.every((v) => v.n > 0n) && (V.some((v) => cmp(v, T) > 0) || cmp(times(T, { n: 3n, d: 1n }), times(sum, { n: 2n, d: 1n })) < 0 || cmp(times(T, { n: 2n, d: 1n }), times(sum, { n: 3n, d: 1n })) > 0)) return { not: 'the total is too far from the sum of the figures to be about them' };
  if (cmp(V.reduce(times), T) === 0) return { not: 'the total is the product of the figures, not their sum' };
  const pool = [...V, ...e.earlier.map(dec)];
  if (pool.length > 14) return { not: 'states a total after too many figures to be sure which belong to it' };
  for (let set = 1; set < 1 << pool.length; set++) {
    let sum = ZERO;
    for (let i = 0; i < pool.length; i++) if (set & (1 << i)) sum = plus(sum, pool[i]);
    if (cmp(sum, T) === 0) return { not: 'the total matches only some of the figures, or some from an earlier sentence' };
  }
  return r;
}

// --- percentages ------------------------------------------------------------

const pctText = (x) => show(x, { suffix: '%', max: 1 });

function percentOf(e) {
  if (!e.result) return { not: 'states a percentage of an amount, but no result' };
  if (!e.of) return { not: 'amount doomdiff could not read' };
  const Y = read(e.of); const Z = read(e.result); const P = read({ value: e.percent, scale: 0, percent: true });
  if (Y.currency && Z.currency && Y.currency !== Z.currency) return { not: 'mixes currencies, and no exchange rate is given' };
  if (Y.unit && Z.unit && Y.unit.toLowerCase().replace(/s$/, '') !== Z.unit.toLowerCase().replace(/s$/, '')) return { not: 'the amount and the result are in different units' };
  const value = over(times(P.v, Y.v), HUNDRED);
  if (within(value, Z.v, soften(e) ? roundStep(Z) : Z.step)) return { ok: true };
  // 33% of 300 = 100: the percentage is the rounded figure, and it is right.
  if (Y.v.n !== 0n && within(times(over(Z.v, Y.v), HUNDRED), P.v, P.step)) return { ok: true };
  const correct = show(value, { currency: Z.currency || Y.currency, suffix: Z.unit ? ` ${Z.unit}` : Z.percent ? '%' : '' });
  if (Y.scale && !Z.scale && !Z.currency) return { not: 'the result leaves out "million" or similar', closest: `${e.percent}% of ${withUnit(e.of)} = ${correct}` };
  return { label: 'arithmetic drift', stated: e.result.raw, correct, why: null };
}

function share(e) {
  const A = read(e.part); const B = read(e.of); const P = read({ value: e.percent, scale: 0, percent: true });
  if (B.v.n === 0n) return { not: 'divides by zero' };
  const value = times(over(A.v, B.v), HUNDRED);
  if (within(value, P.v, soften(e) ? roundStep(P) : P.step)) return { ok: true };
  const rest = minus(B.v, A.v);
  const wrongBase = rest.n > 0n && within(times(over(A.v, rest), HUNDRED), P.v, P.half);
  return { label: wrongBase ? 'percentage base error' : 'arithmetic drift', stated: `${e.percent}%`, correct: pctText(value), why: wrongBase ? 'worked out against the remainder, not the whole' : null };
}

function change(e) {
  if (!e.from || !e.to) return { not: 'figures doomdiff could not read' };
  const time = [e.from.unit, e.to.unit].some((u) => u && (UNITS.get(u.toLowerCase()) || {}).family === 'time');
  const A = read(e.from, time); const B = read(e.to, time);
  // "from 80 to 100 users": the unit is said once.
  if (!A.unit) { A.unit = B.unit; A.known = B.known; } else if (!B.unit) { B.unit = A.unit; B.known = A.known; }
  if (A.currency && B.currency && A.currency !== B.currency) return { not: 'mixes currencies, and no exchange rate is given' };
  if (A.percent !== B.percent) return { not: 'compares a percentage with an amount' };
  if (!A.scale !== !B.scale && !(A.currency && B.currency)) return { not: 'one figure may leave out "million" or similar' };
  if ((A.unit || '').toLowerCase().replace(/s$/, '') !== (B.unit || '').toLowerCase().replace(/s$/, '')) {
    if (!A.known || !B.known || A.known.family !== B.known.family) return { not: 'compares two different units' };
    for (const q of [A, B]) { q.v = times(q.v, q.known.factor); q.half = times(q.half, q.known.factor); }
  }
  const P = read({ value: e.percent, scale: 0, percent: true });
  const diff = minus(B.v, A.v);
  const soft = soften(e);
  const step = soft ? roundStep(P) : P.step;
  const stated = `${e.percent}${e.points ? ' percentage points' : '%'}`;
  const went = diff.n > 0n ? 'up' : diff.n < 0n ? 'down' : null;
  if (e.points) {
    if (!A.percent) return { not: 'gives percentage points for figures that are not percentages' };
    if (within(abs(diff), P.v, step)) return { ok: true };
    return { label: 'arithmetic drift', stated, correct: show(abs(diff), { suffix: ' percentage points' }), why: null };
  }
  if (A.v.n <= 0n || B.v.n < 0n) return { not: 'a percentage change from zero or a negative figure has no clear meaning' };
  const pc = (a, b) => abs(times(over(minus(b, a), a), HUNDRED));
  const value = pc(A.v, B.v);
  const correct = `${pctText(value)}${went ? (went === 'up' ? ' increase' : ' decrease') : ''}`;
  const closest = `from ${withUnit(e.from)} to ${withUnit(e.to)} is a ${correct}`;
  if (within(value, P.v, step)) {
    if (!went || !e.direction || e.direction === went) return { ok: true };
    return e.directionInQuote
      ? { label: 'arithmetic drift', stated: `${stated} ${e.direction === 'up' ? 'increase' : 'decrease'}`, correct, why: `the figures go ${went}` }
      : { not: 'the wording around it may say the opposite direction', closest };
  }
  if (A.percent && within(abs(diff), P.v, step)) return { label: 'percentage base error', stated, correct: `${show(abs(diff), { suffix: ' percentage points' })}, or a ${correct}`, why: 'percentage points were given as a percentage' };
  // Divided by the new figure instead of the old one.
  if (B.v.n > 0n && cmp(abs(minus(pc(B.v, A.v), P.v)), P.half) <= 0) return { label: 'percentage base error', stated, correct, why: 'worked out from the new figure, not the starting one' };
  if (soft || A.fuzzy || B.fuzzy) {
    const h = (q) => (q.fuzzy || soft ? q.half : ZERO);
    const lo = [minus(A.v, h(A)), plus(A.v, h(A))]; const hi = [minus(B.v, h(B)), plus(B.v, h(B))];
    const ends = [pc(lo[0], hi[0]), pc(lo[0], hi[1]), pc(lo[1], hi[0]), pc(lo[1], hi[1])].sort(cmp);
    if (cmp(P.v, minus(ends[0], P.half)) >= 0 && cmp(P.v, plus(ends[3], P.half)) <= 0) return { not: 'off by no more than the rounding of the figures shown', closest };
  }
  return { label: 'arithmetic drift', stated, correct, why: null };
}

// --- tables -----------------------------------------------------------------

// Columns whose total row is usually not a sum.
const NOT_A_SUM = /\b(?:avg|average|mean|median|rate|ratio|per|unit|score|growth|change|age|margin|year|rank|share price|id|min|max|cagr|yoy|roi|ctr|cpc|cpm|cpa)\b|\/|^#$/i;

function column(t, c) {
  const V = c.values.map((q) => read(q)); const T = read(c.total);
  const all = [...V, T];
  if (t.subtotals) return { not: 'has subtotal rows, so adding every row would count some twice' };
  if (new Set(all.map((q) => q.currency).filter(Boolean)).size > 1) return { not: 'mixes currencies' };
  if (new Set(all.map((q) => q.percent)).size > 1) return { not: 'mixes percentages and amounts' };
  if (new Set(all.map((q) => (q.unit || '').toLowerCase()).filter(Boolean)).size > 1) return { not: 'mixes units' };
  const sum = V.reduce((a, q) => plus(a, q.v), ZERO);
  if (cmp(sum, T.v) === 0) return { ok: true };
  const suffix = T.percent ? '%' : T.unit ? ` ${T.unit}` : '';
  const correct = show(sum, { currency: T.currency, suffix, min: T.places });
  const closest = `the ${V.length} rows doomdiff could read add up to ${correct}`;
  if (c.unread.some((u) => !/^(?:[-–—]|n\/?a|nil|none|)$/i.test(u.raw))) return { not: 'has cells doomdiff could not read as numbers', closest };
  if (V.length < 2) return { not: 'has only one row to add' };
  // Cents are exact; other decimals, percentages and millions may be rounded.
  const fuzzy = (q) => q.fuzzy || (q.places > 0 && !(q.currency && q.places === 2));
  const slack = all.reduce((a, q) => (fuzzy(q) ? plus(a, q.half) : a), ZERO);
  if (cmp(abs(minus(sum, T.v)), slack) <= 0) return { not: 'off by no more than the rounding of the figures shown', closest };
  if (T.percent && cmp(T.v, HUNDRED) !== 0) return { not: 'its total is a rate, not a sum', closest };
  // "Total users: 900" under "Speed: 50" is not the sum of what is above it.
  if (t.list && !t.plain) return { not: 'may not be the total of the lines above it', closest };
  if (NOT_A_SUM.test(c.name)) return { not: 'its total may be an average or a rate, not a sum', closest };
  const mean = over(sum, { n: BigInt(V.length), d: 1n });
  const sorted = V.map((q) => q.v).sort(cmp);
  if (within(mean, T.v, T.step) || (cmp(T.v, sorted[0]) >= 0 && cmp(T.v, sorted[sorted.length - 1]) <= 0)) return { not: 'its total is within the range of its rows, so it may be an average', closest: `${closest}, and average ${show(mean, { currency: T.currency, suffix, max: T.places + 1 })}` };
  return { label: 'total mismatch', stated: c.total.raw, correct, why: `the ${V.length} rows of "${c.name}" add up to this` };
}

// A mean or median row. The simple average is what a reader would work out; a
// weighted one can differ, but no average can fall outside the figures it averages.
function average(t, c) {
  const V = c.values.map((q) => read(q)); const T = read(c.total);
  const all = [...V, T];
  if (t.subtotals) return { not: 'has subtotal rows' };
  if (new Set(all.map((q) => q.currency).filter(Boolean)).size > 1 || new Set(all.map((q) => q.percent)).size > 1 || new Set(all.map((q) => (q.unit || '').toLowerCase()).filter(Boolean)).size > 1) return { not: 'mixes units, currencies or percentages' };
  if (c.unread.length) return { not: 'has cells doomdiff could not read as numbers' };
  if (V.length < 2) return { not: 'has only one row to average' };
  const sorted = V.map((q) => q.v).sort(cmp);
  const mid = sorted.length >> 1;
  const value = t.sum === 'median' ? (sorted.length % 2 ? sorted[mid] : over(plus(sorted[mid - 1], sorted[mid]), { n: 2n, d: 1n })) : over(V.reduce((a, q) => plus(a, q.v), ZERO), { n: BigInt(V.length), d: 1n });
  if (within(value, T.v, T.step)) return { ok: true };
  const correct = show(value, { currency: T.currency, suffix: T.percent ? '%' : T.unit ? ` ${T.unit}` : '', max: T.places + 1 });
  const closest = `the simple ${t.sum} of the ${V.length} rows is ${correct}`;
  // The rows themselves may be rounded.
  const slack = plus(T.half, V.reduce((a, q) => (cmp(q.half, a) > 0 ? q.half : a), ZERO));
  if (cmp(abs(minus(value, T.v)), slack) <= 0) return { not: 'off by no more than the rounding of the figures shown', closest };
  const outside = cmp(T.v, minus(sorted[0], slack)) < 0 || cmp(T.v, plus(sorted[sorted.length - 1], slack)) > 0;
  if (!outside && (t.weights || T.percent)) return { not: 'may be a weighted average', closest };
  return { label: 'arithmetic drift', stated: c.total.raw, correct, why: `the ${t.sum} of the ${V.length} rows of "${c.name}"` };
}

// "110 kg at $33/kg = $3,630"
function priced(e) {
  if (!e.qty || !e.price || !e.result) return { not: 'figures doomdiff could not read' };
  const Q = read(e.qty); const P = read(e.price); const R = read(e.result);
  if (P.currency !== R.currency) return { not: 'mixes currencies, and no exchange rate is given' };
  const one = (u) => (u || '').toLowerCase().replace(/(?:ies)$/, 'y').replace(/s$/, '');
  let factor = { n: 1n, d: 1n };
  if (e.per && one(e.per) !== one(e.unit)) {
    const a = UNITS.get((e.unit || '').toLowerCase()); const b = UNITS.get(e.per.toLowerCase());
    if (!a || !b || a.family !== b.family) return { not: `the price is per ${e.per}, and the amount is in ${e.unit || 'no unit'}` };
    factor = over(a.factor, b.factor);
  }
  const value = times(times(Q.v, factor), P.v);
  if (within(value, R.v, soften(e) ? roundStep(R) : R.step)) return { ok: true };
  const correct = show(value, { currency: R.currency, min: value.d === 1n ? 0 : 2, max: 2 });
  const h = (q) => (q.fuzzy || soften(e) ? q.half : ZERO);
  const top = plus(times(times(plus(Q.v, h(Q)), factor), plus(P.v, h(P))), R.half); const low = minus(times(times(minus(Q.v, h(Q)), factor), minus(P.v, h(P))), R.half);
  if ([Q, P, R].some((q) => q.fuzzy) && cmp(R.v, low) >= 0 && cmp(R.v, top) <= 0) return { not: 'off by no more than the rounding of the figures shown', closest: `${e.qty.raw} × ${e.price.raw} = ${correct}` };
  return { label: 'arithmetic drift', stated: e.result.raw, correct, why: 'price times quantity' };
}

// --- ISBN -------------------------------------------------------------------

function isbn(e) {
  const d = e.isbn;
  let check;
  if (d.length === 13) {
    if (/X/.test(d) || !/^97[89]/.test(d)) return { label: 'invalid ISBN', stated: d, correct: 'a 13-digit ISBN is all digits and starts with 978 or 979', why: null };
    const s = [...d.slice(0, 12)].reduce((a, x, i) => a + Number(x) * (i % 2 ? 3 : 1), 0);
    check = String((10 - (s % 10)) % 10);
  } else {
    if (/X/.test(d.slice(0, 9))) return { label: 'invalid ISBN', stated: d, correct: 'X can only be the last character', why: null };
    const s = [...d.slice(0, 9)].reduce((a, x, i) => a + Number(x) * (10 - i), 0);
    check = '0123456789X'[(11 - (s % 11)) % 11];
  }
  if (check === d[d.length - 1]) return { ok: true };
  return { label: 'invalid ISBN', stated: `check digit ${d[d.length - 1]}`, correct: `check digit ${check} for ${d.slice(0, -1)}`, why: 'at least one digit is wrong' };
}

// --- the bare numbers of a finding --------------------------------------------
// What the Claude Code hook may write to its log: the operands, the stated figure
// and the correct one. Never wording. A unit is kept only if it is one doomdiff
// knows ("km"), and any other word is dropped, so nothing from the text gets through.

const OWN_WORDS = new Set('about increase decrease percentage points or a no single answer check digit for thousand million billion trillion bn k m b'.split(' '));
const bare = (s) => String(s).replace(/[\p{L}][\p{L}\p{N}_'’²³µ°/-]*/gu, (w) => (OWN_WORDS.has(w.toLowerCase()) || UNITS.has(w.toLowerCase()) ? w : '')).replace(/\s+/g, ' ').trim();

function figuresOf(i, r) {
  const num = (q) => bare(q.raw + (q.unit && !q.raw.endsWith(q.unit) ? ` ${q.unit}` : ''));
  const out = (how, operands, stated, ops) => ({ how, operands, ...(ops ? { ops } : {}), stated: bare(stated), correct: r.label === 'invalid ISBN' && !/^check/.test(r.correct) ? 'not a valid ISBN' : bare(r.correct) });
  switch (i.kind) {
    case 'equation': return out('sum', i.operands.map(num), num(i.result), i.ops);
    case 'statedTotal': return out('sum', i.operands.map(num), num(i.result), i.operands.slice(1).map(() => '+'));
    case 'statedMean': return out('mean', i.operands.map(num), num(i.result));
    case 'percentOf': return out('of', [`${i.percent}%`, num(i.of)], num(i.result));
    case 'share': return out('of', [num(i.part), num(i.of)], `${i.percent}%`);
    case 'change': return out('change', [num(i.from), num(i.to)], r.stated);
    case 'priced': return out('sum', [bare(`${i.qty.raw} ${i.unit || ''}`), num(i.price)], num(i.result), ['*']);
    case 'isbn': return out('isbn', [i.isbn], /^check/.test(r.stated) ? r.stated : '');
    default: { // a table column
      const v = i.column.values.slice(0, 12).map(num);
      return { ...out(i.sum === 'total' ? 'sum' : i.sum, v, num(i.column.total), i.sum === 'total' ? v.slice(1).map(() => '+') : null), ...(i.column.values.length > 12 ? { more: i.column.values.length - 12 } : {}) };
    }
  }
}

// The same thing on screen: "3 + 4 + 2 = 10, should be 9".
function showFigures(f) {
  const sign = { '+': '+', '-': '−', '*': '×', '/': '÷' };
  const more = f.more ? ` and ${f.more} more` : '';
  const left = f.how === 'sum' ? f.operands.map((o, k) => (k ? `${sign[(f.ops || [])[k - 1]] || '+'} ${o}` : o)).join(' ') + more
    : f.how === 'of' ? f.operands.join(' of ')
      : f.how === 'change' ? f.operands.join(' → ')
        : f.how === 'isbn' ? f.operands[0] : `${f.how} of ${f.operands.join(', ')}${more}`;
  const said = f.how === 'change' || f.how === 'isbn' ? (f.stated ? `, ${f.stated}` : '') : ` = ${f.stated}`;
  return `${left}${said}, should be ${f.correct}`;
}

// --- all of it --------------------------------------------------------------

const CHECKS = { equation, statedTotal, statedMean, percentOf, share, change, isbn, priced };

/**
 * @param extracted what extract() returned
 * @param options.figures also give each finding's bare numbers (see figuresOf)
 * @returns {{ findings: {label, line, quote, stated, correct, why}[], checked: {line, quote}[], notChecked: {reason, line, quote}[] }}
 */
function checkNumbers(extracted, { figures = false } = {}) {
  const findings = []; const checked = []; const notChecked = [];
  const file = (r, line, quote, item) => {
    const at = { line, quote: quote.replace(/\s+/g, ' ').trim() };
    if (r.ok) checked.push(at);
    else if (r.not) notChecked.push({ reason: r.not, ...at, ...(r.closest ? { closest: r.closest } : {}) });
    else findings.push({ label: r.label, ...at, stated: r.stated, correct: r.correct, why: r.why, ...(figures ? { figures: figuresOf(item, r) } : {}) });
  };
  for (const i of extracted.items) {
    if (i.kind === 'table') {
      for (const c of i.columns) {
        if (i.sum === 'total') file(column(i, c), c.total.line, `${c.name}: ${c.values.map((v) => v.raw).join(' + ')}, total ${c.total.raw}`, { ...i, column: c });
        else file(average(i, c), c.total.line, `${c.name}: ${c.values.map((v) => v.raw).join(', ')}, ${i.sum} ${c.total.raw}`, { ...i, column: c });
      }
    }
    else if (CHECKS[i.kind]) file(CHECKS[i.kind](i), i.line, i.quote, i);
  }
  for (const f of extracted.figures) notChecked.push({ reason: 'figure with no calculation stated', line: f.line, quote: f.quote });
  notChecked.sort((a, b) => a.line - b.line);
  return { findings, checked, notChecked };
}

module.exports = { checkNumbers, showFigures };
