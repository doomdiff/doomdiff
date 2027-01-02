'use strict';
// `doomdiff text`: puts the number and citation checks together and prints them.
// Sections, in the code report's layout (the middle two only when they apply):
//   WRONG          findings that were verified, each with its failure pattern
//   LOOKUP FAILED  no usable answer came back; says nothing about the source
//   NOT FOUND      the service answered, but its search did not turn it up; not proof
//   NOT CHECKED  printed on every run, clean or not, so silence is never read as
//                approval
//   CLEAN        one line: how much did check out

const { extract } = require('./extract');
const { checkNumbers, showFigures } = require('./numbers');
const { checkCitations } = require('./citations');
const { palette, LABEL_W } = require('../report/text');
const { version } = require('../../package.json');

const pl = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const FIGURE = 'figure with no calculation stated';
// Common and rarely interesting one by one: a count, unless --verbose.
const ROLLED_UP = {
  [FIGURE]: (n) => `${pl(n, 'figure')} with no calculation stated, so nothing to recompute`,
  'code block': (n) => `${pl(n, 'code block')}, not read`,
  'inline code': (n) => `${pl(n, 'piece')} of inline code with a figure or address, not read`,
  'link that is not a web address': (n) => `${pl(n, 'link')} to a local file, not followed`,
};
const SHOWN = 5; // of any other single reason, before "+ N more"

async function checkText(source, options = {}) {
  const found = extract(source);
  const numbers = checkNumbers(found);
  const cites = await checkCitations(found, options);
  const byLine = (a, b) => a.line - b.line;
  const wrong = [...numbers.findings, ...cites.findings].sort(byLine);
  const notChecked = [
    ...numbers.notChecked, ...cites.notChecked,
    ...found.skipped.map((s) => ({ reason: s.what, line: s.line, quote: s.quote })),
  ].sort(byLine);
  return {
    status: wrong.length ? 'findings' : notChecked.length ? 'not-fully-checked' : 'clean',
    wrong, notChecked,
    clean: { figures: numbers.checked.length, citations: cites.checked.length, inText: cites.inText, items: [...numbers.checked, ...cites.checked].sort(byLine) },
    network: cites.network,
  };
}

const lineList = (xs) => { const u = [...new Set(xs.map((x) => x.line))]; return `line${u.length === 1 ? '' : 's'} ${u.slice(0, 8).join(', ')}${u.length > 8 ? ', …' : ''}`; };
// A citation is printed whole: the reader has to compare it with a real paper, and the
// word that differs can be the last one. Past any normal length the middle goes, never
// the title's end or a DOI.
const WHOLE = 500;
const isCitation = (n) => /citation|dead link/.test(n.label || '');
const middle = (s) => (s.length > WHOLE ? `${s.slice(0, WHOLE - 200)} … ${s.slice(-200)}` : s);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Counts and nouns only, like the code report.
function headline(r) {
  const parts = [];
  if (r.wrong.length) parts.push(`${r.wrong.length} wrong`);
  // Bare figures make no claim to check; they have their own line below.
  const count = (lookup) => r.notChecked.filter((n) => n.lookup === lookup && n.reason !== FIGURE).length;
  if (count('failed')) parts.push(`${pl(count('failed'), 'lookup')} failed`);
  if (count('not found')) parts.push(`${count('not found')} not found`);
  parts.push(`${count(undefined)} not checked`);
  parts.push(`${r.clean.figures + r.clean.citations} checked out`);
  return parts.join(' · ');
}

function renderReport(r, { name = 'stdin', color = false, verbose = false } = {}) {
  const c = palette(color);
  const pad = ' '.repeat(LABEL_W);
  const out = [`${c.bold('doomdiff text'.padEnd(LABEL_W))}${name}  ${headline(r)}`];
  const section = (label, rows, paint) => { out.push(''); rows.forEach((row, i) => out.push((i === 0 ? paint(c.bold(label.padEnd(LABEL_W))) : pad) + row)); };

  if (r.wrong.length) {
    const rows = [];
    for (const f of r.wrong) {
      rows.push(`${c.red(f.label)}  ${c.dim(`line ${f.line}`)}`);
      rows.push(`  ${isCitation(f) && !verbose ? middle(f.quote) : clip(f.quote, verbose ? Infinity : 160)}`);
      rows.push(`  ${c.dim('stated  ')}  ${f.stated}`);
      rows.push(`  ${c.dim('correct ')}  ${f.correct}`);
      if (f.why) rows.push(`  ${c.dim('why     ')}  ${f.why}`);
    }
    section('WRONG', rows, c.red);
  }

  // Items by reason: single ones first, then what is only counted.
  const rowsOf = (items) => {
    const groups = new Map();
    for (const n of items) { if (!groups.has(n.reason)) groups.set(n.reason, []); groups.get(n.reason).push(n); }
    const rows = [];
    const rolled = [];
    for (const [reason, list] of groups) {
      if (ROLLED_UP[reason] && !verbose) { rolled.push(`${ROLLED_UP[reason](list.length)}  ${c.dim(reason === FIGURE ? '(--verbose to list)' : lineList(list))}`); continue; }
      rows.push(`${reason}`);
      for (const n of verbose ? list : list.slice(0, SHOWN)) {
        rows.push(`  ${c.dim(`line ${n.line}`)}  ${isCitation(n) && !verbose ? middle(n.quote) : clip(n.quote, verbose ? Infinity : 110)}`);
        if (n.closest) rows.push(`    ${c.dim(`closest reading: ${clip(n.closest, verbose ? Infinity : 150)}`)}`);
        if (n.got) rows.push(`    ${c.dim(`closest: ${n.got}`)}`);
        if (n.differs) rows.push(`    differs: ${n.differs}`);
      }
      if (!verbose && list.length > SHOWN) rows.push(c.dim(`  + ${list.length - SHOWN} more  (--verbose to list)`));
    }
    return [...rows, ...rolled];
  };
  const kind = (lookup) => r.notChecked.filter((n) => n.lookup === lookup);
  const changing = [...r.wrong, ...r.notChecked].filter((n) => n.canChange).length;
  const rerun = r.network.unreachable ? [c.yellow('the network could not be reached, so no citation was looked up')]
    : changing ? [c.yellow(`${pl(changing, 'result')} could change on a rerun, because a lookup failed or timed out`)] : [];
  const failed = kind('failed');
  if (failed.length) section('LOOKUP FAILED', [...rerun.splice(0), ...rowsOf(failed), c.dim('no usable answer came back, which says nothing about these sources')], c.yellow);
  const missing = kind('not found');
  if (missing.length) section('NOT FOUND', [...rerun.splice(0), ...rowsOf(missing), c.dim('the service answered, but its search did not turn these up. It misses real papers too, so this is not proof')], c.yellow);
  section('NOT CHECKED', [...rerun, ...rowsOf(kind(undefined)), c.dim('whether the text is true, or its sources say what it claims: never checked')], c.yellow);

  const n = r.clean.figures + r.clean.citations;
  const parts = [r.clean.figures && pl(r.clean.figures, 'calculation'), r.clean.citations && pl(r.clean.citations, 'citation or link', 'citations and links')].filter(Boolean);
  section('CLEAN', [n ? `${n} checked out: ${parts.join(', ')}` : 'nothing was checked and found right'], c.cyan);
  if (verbose) for (const x of r.clean.items) out.push(`${pad}  ${c.dim(`line ${x.line}`)}  ${clip(x.quote, 110)}`);
  return `${out.join('\n')}\n`;
}

function renderTextJson(r, { name = null } = {}) {
  return `${JSON.stringify({ tool: 'doomdiff', command: 'text', version, schema: 1, file: name, ...r }, null, 2)}\n`;
}

const textHasFindings = (r) => r.wrong.length > 0;

// --- the plugin's inline line -------------------------------------------------

const MAX_INLINE = 200000; // characters; an answer longer than this is cut

// What the hook needs to know about Claude's last message, or null when it has
// neither a wrong figure nor a citation. Offline: figures are recomputed, citations
// only counted. `wrong` is the phrase to show, null when the figures are right.
function inlineText(message) {
  if (typeof message !== 'string' || !/\d/.test(message)) return null;
  const found = extract(message.slice(0, MAX_INLINE));
  const { findings } = checkNumbers(found, { figures: true });
  const byLabel = new Map();
  for (const f of findings) byLabel.set(f.label, (byLabel.get(f.label) || 0) + 1);
  const parts = [...byLabel].map(([label, n]) => `${n} ${label}${n === 1 || label.endsWith('drift') ? '' : label.endsWith('mismatch') ? 'es' : 's'}`);
  // The answer has no line numbers to point at, so the first one is spelled out.
  if (findings.length) parts[0] += `: ${showFigures(findings[0].figures)}`;
  const citations = countCitations(found);
  return parts.length || citations ? { wrong: parts.join(' · ') || null, figures: findings.slice(0, 5).map((f) => ({ label: f.label, ...f.figures })), findings: findings.length, citations } : null;
}

// How many sources an answer cites. An identifier inside a reference, or on the same
// line as an in-text citation, is the same source, not another one. A full reference
// doomdiff could not read is still a source.
function countCitations({ items, skipped }) {
  const cites = items.filter((i) => i.kind === 'citation');
  const refs = cites.filter((i) => i.form === 'reference');
  const ids = items.filter((i) => ['doi', 'arxiv', 'pmid'].includes(i.kind) && !refs.some((r) => i.start >= r.start && i.end <= r.end + 1));
  const unread = skipped.filter((x) => /^full reference/.test(x.what)).length;
  const perLine = new Map(); // line -> [in-text citations, identifiers]
  const at = (line) => { if (!perLine.has(line)) perLine.set(line, [0, 0]); return perLine.get(line); };
  if (!refs.length) for (const c of cites) at(c.line)[0]++; // with a reference list, in-text citations repeat it
  for (const i of ids) at(i.line)[1]++;
  return refs.length + unread + [...perLine.values()].reduce((n, [c, i]) => n + Math.max(c, i), 0);
}

// The hook's whole line, or null for silence. Something wrong is always said.
// Citations alone are said once a session, with how to check them; after that only
// beside something wrong, so the line never becomes one people stop reading.
// `unread` (from countUnread) is likewise passed only once a session.
function inlineLine({ code = null, said = null, told = false, unread = null }) {
  const parts = [code, said && said.wrong].filter(Boolean);
  if (unread) parts.push(`${pl(unread.n, 'file')} in this repository that doomdiff cannot parse (${unread.kinds}), imports not checked`);
  const n = said ? said.citations : 0;
  const teach = n > 0 && !told;
  if (teach) parts.push(`${pl(n, 'citation')} in that answer, not looked up. Run \`doomdiff text <file>\` to check ${n === 1 ? 'it' : 'them'}.`);
  else if (n && (code || said.wrong)) parts.push(`${pl(n, 'citation')} not looked up`);
  return parts.length ? { line: `doomdiff: ${parts.join(' · ')}`, teach } : null;
}

module.exports = { checkText, renderReport, renderTextJson, textHasFindings, inlineText, inlineLine };
