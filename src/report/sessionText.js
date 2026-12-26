'use strict';
// Terminal report for `doomdiff session`. Same layout as the main report: a
// headline of at most three findings, then one block per prompt.

const path = require('path');
const { palette, describeQuiet, quietLabel, LABEL, delta, LABEL_W, KIND_W } = require('./text');
const { KEEP_DAYS } = require('../plugin/store');
const { showFigures } = require('../text/numbers');

const MAX_FILES = 8;
const pl = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hhmm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const quote = (p) => {
  if (p.text === null || p.text === undefined) return '(prompt text not recorded)';
  const one = p.text.replace(/\s+/g, ' ').trim();
  const shown = one.length > 70 ? `${one.slice(0, 69)}…` : one;
  return `"${shown}"`;
};
const who = (ns) => (ns.length === 1 ? `prompt ${ns[0]}` : `prompts ${ns.join(', ')}`);

function headline(r) {
  const parts = [pl(r.prompts.length, 'prompt')];
  const findings = [];
  const dangling = []; const quiet = [];
  let nd = 0; let nq = 0;
  for (const s of r.segments) {
    const ns = s.prompts.map((p) => p.n);
    const k = s.prompts.length ? ns : null;
    const d = s.still.reduce((a, g) => a + g.importers.length, 0);
    if (d) { nd += d; dangling.push(...(k || ['between'])); }
    if (s.quiet.length) { nq += s.quiet.length; quiet.push(...(k || ['between'])); }
  }
  const where = (xs) => { const u = [...new Set(xs)]; const nums = u.filter((x) => x !== 'between'); return nums.length ? ` (${who(nums)}${u.includes('between') ? ', between prompts' : ''})` : ' (between prompts)'; };
  if (nd) findings.push(`${pl(nd, 'import')} dangling${where(dangling)}`);
  // From Claude's answers. Citations are not findings, so they come after.
  const answered = (k) => { const ps = r.prompts.filter((p) => p.answer && p.answer[k]); return [ps.reduce((a, p) => a + p.answer[k], 0), ps.map((p) => p.n)]; };
  const [nw, wrongIn] = answered('findings');
  const [nc, citedIn] = answered('citations');
  if (nw) findings.push(`${pl(nw, 'wrong figure')}${where(wrongIn)}`);
  if (nq) findings.push(`${pl(nq, 'quiet addition')}${where(quiet)}`);
  if (nc) findings.push(`${pl(nc, 'citation')} not looked up${where(citedIn)}`);
  const open = r.prompts.filter((p) => !p.stopped).length;
  if (open) findings.push(`${pl(open, 'prompt')} ended, unknown how`);
  return [...parts, ...findings.slice(0, 3), ...(findings.length > 3 ? [`${findings.length - 3} more`] : [])];
}

function renderSession(r, { color = false, verbose = false } = {}) {
  const c = palette(color);
  if (r.empty && r.nodeMissing) {
    return [
      `${c.bold('doomdiff'.padEnd(LABEL_W))}no snapshots were taken: node was not available`,
      '',
      `${' '.repeat(LABEL_W)}The doomdiff hooks ran (last at ${new Date(r.nodeMissing).toISOString().slice(0, 16).replace('T', ' ')} UTC) but could not`,
      `${' '.repeat(LABEL_W)}find node, so nothing was recorded for ${r.root}.`,
      `${' '.repeat(LABEL_W)}This is not a clean session. Install node, or put it on the PATH Claude Code`,
      `${' '.repeat(LABEL_W)}starts hooks with, then start a new session.`,
      '',
    ].join('\n');
  }
  if (r.empty) {
    return [
      `${c.bold('doomdiff'.padEnd(LABEL_W))}no session recorded for this repository`,
      '',
      `${' '.repeat(LABEL_W)}No snapshots were found for ${r.root}`,
      `${' '.repeat(LABEL_W)}in ${r.searched.length ? r.searched.join(', ') : '(no doomdiff plugin data folder exists)'}.`,
      `${' '.repeat(LABEL_W)}This is not a clean session: nothing was recorded at all.`,
      `${' '.repeat(LABEL_W)}If the doomdiff plugin is installed, its hooks did not run here. They need`,
      `${' '.repeat(LABEL_W)}node on the PATH Claude Code runs hooks with: check that \`node --version\` works`,
      `${' '.repeat(LABEL_W)}in the terminal you start Claude Code from. Sessions older than ${KEEP_DAYS} days are removed.`,
      '',
    ].join('\n');
  }
  if (r.list) {
    const rows = r.list.map((s) => `${String(s.id).slice(0, 8)}  ${new Date(s.first).toISOString().slice(0, 10)} ${hhmm(s.first)}–${hhmm(s.last)}  ${pl(s.prompts, 'prompt')}`);
    return `${c.bold('sessions'.padEnd(LABEL_W))}${rows.join(`\n${' '.repeat(LABEL_W)}`)}\n`;
  }

  const lines = [];
  const pad = ' '.repeat(LABEL_W);
  const block = (lbl, rows, paint = c.cyan) => {
    if (lines.length) lines.push('');
    rows.forEach((row, i) => lines.push((i === 0 ? paint(c.bold(lbl.padEnd(LABEL_W))) : pad) + row));
  };
  const files = (chs) => {
    if (!chs.length) return [c.dim('no files changed')];
    const add = chs.reduce((a, x) => a + (x.added || 0), 0);
    const del = chs.reduce((a, x) => a + (x.removed || 0), 0);
    const shown = verbose ? chs : chs.slice(0, MAX_FILES);
    const w = Math.min(44, Math.max(...shown.map((x) => x.path.length)));
    const out = [`${pl(chs.length, 'file')}  +${add} −${del}`];
    for (const x of shown) {
      const what = x.status === 'renamed' ? `renamed from ${x.oldPath}` : x.status;
      out.push(`${x.path.padEnd(w)}  ${what.padEnd(9)}${delta(x) ? `  ${c.dim(delta(x))}` : ''}`);
    }
    if (chs.length > shown.length) out.push(c.dim(`+ ${chs.length - shown.length} more  (--verbose to list)`));
    return out;
  };
  const findingsRows = (s) => {
    const out = [];
    for (const g of s.still) {
      const what = g.status === 'renamed' ? `renamed → ${g.renamedTo}` : 'deleted';
      out.push(`${c.red(c.bold('still imported'))}  ${g.path}  ${c.dim(`${what} here, imported now`)}  ${c.dim(LABEL.dangling)}`);
      for (const imp of g.importers) out.push(`                  ← ${imp.file}:${imp.line}  ${c.dim(`'${imp.spec}'`)}`);
    }
    for (const f of s.quiet) out.push(`${c.yellow(c.bold('added/changed'))}   ${f.kind.padEnd(KIND_W)}${describeQuiet(f)}  ${c.dim(quietLabel(f))}`);
    if (s.background.length) {
      out.push(`${c.yellow(c.bold('background'))}      ${s.runningAtStart.length ? 'a background agent was running during this time:' : 'a background agent was still running when this prompt ended:'}`);
      for (const b of s.background) out.push(`                  ${b.id ? String(b.id).slice(0, 8) : '?'} ${b.description ? `"${b.description}"` : ''}${b.agent_type ? ` (${b.agent_type})` : ''}`);
      out.push(c.dim('                  these changes may include its work'));
    }
    return out;
  };
  const answerRows = (p) => {
    if (!p.answer) return [];
    const { findings, wrong, citations } = p.answer;
    const out = wrong.map((w) => `${c.red(c.bold('wrong figure'))}    ${w.label}: ${showFigures(w)}  ${c.dim('[in the answer]')}`);
    if (findings > wrong.length) out.push(`${c.red(c.bold('wrong figure'))}    ${wrong.length ? `+ ${findings - wrong.length} more` : findings} in the answer`);
    if (citations) out.push(`${c.yellow(c.bold('citations'))}       ${citations} in the answer, not looked up. ${c.dim(`Save it and run doomdiff text <file> to check ${citations === 1 ? 'it' : 'them'}`)}`);
    return out;
  };
  const since = (s) => {
    if (s.noBaseline) return c.dim('no snapshot before this prompt and no commit to compare with');
    if (s.baselineIsHead) return c.dim(`no snapshot before this prompt: compared with commit ${s.baselineIsHead}, so uncommitted work from before the session is included`);
    if (!s.from) return '';
    if (s.from.event === 'SessionStart') return c.dim(`since the session started (${hhmm(s.from.t)})`);
    const prevP = r.prompts.find((p) => p.id === s.from.prompt);
    return c.dim(`since ${prevP ? `prompt ${prevP.n}` : 'the previous prompt'} ended (${hhmm(s.from.t)})`);
  };

  // Header.
  const span = `${hhmm(r.session.first)}–${hhmm(r.session.last)}`;
  block('session', [
    `${String(r.session.id).slice(0, 8)}  ${span}  ${path.basename(r.root)}`,
    c.dim("each prompt's changes run from the end of the previous prompt, so they include"),
    c.dim('anything changed in between: hand edits, background agents'),
  ]);

  for (const s of r.segments) {
    if (s.kind === 'after' || s.kind === 'between') {
      if (!s.changes.length) continue;
      const lbl = s.kind === 'after' ? 'since' : 'between';
      const head = s.kind === 'after'
        ? `the last prompt ended (${hhmm(s.from.t)}): changed while no prompt was running`
        : `prompts, while Claude Code was not running (resumed ${hhmm(s.to.t)})`;
      block(lbl, [head, ...findingsRows(s), ...files(s.changes)]);
      continue;
    }
    // Prompt blocks: every prompt in the segment gets its header; the change
    // list belongs to the segment as a whole.
    s.prompts.forEach((p, i) => {
      const rows = [`${hhmm(p.t)}  ${quote(p)}`];
      if (p.truncated) rows.push(c.dim(`prompt text kept to its first 500 of ${p.chars} characters`));
      const last = i === s.prompts.length - 1;
      if (!p.stopped) {
        rows.push(c.yellow(s.kind === 'open' && last
          ? 'ended, unknown how (or still running): no Stop event yet'
          : 'ended, unknown how: no Stop event (interrupted, failed, or Claude Code closed)'));
      } else if (p.snapshotError) {
        rows.push(c.yellow('ended, but no snapshot could be taken at its end'));
      }
      rows.push(...answerRows(p));
      if (!last) {
        block(`prompt ${p.n}`, [...rows, c.dim(`no snapshot after it: its changes are counted with prompt ${s.prompts[i + 1].n}`)], c.cyan);
        return;
      }
      const ns = s.prompts.map((x) => x.n);
      const span2 = s.kind === 'open' ? c.dim(`${since(s) ? `${since(s)}, ` : ''}up to this report (${hhmm(s.to.t)})`) : since(s);
      if (s.lateBaseline) rows.push(c.dim(`the session-start snapshot finished after this prompt was submitted; edits in that moment are not shown`));
      if (s.diffError) rows.push(c.yellow(`changes could not be read: ${s.diffError}`));
      if (ns.length > 1) rows.push(c.dim(`changes below cover ${who(ns)}`));
      if (span2) rows.push(span2);
      block(`prompt ${p.n}`, [...rows, ...findingsRows(s), ...files(s.changes)], s.still.length || s.quiet.length || (p.answer && p.answer.findings) ? c.red : c.cyan);
    });
  }

  if (r.notChecked.length) block('not checked', r.notChecked.map((x) => c.dim(x)), (x) => x);
  const head = `${c.bold('doomdiff'.padEnd(LABEL_W))}${headline(r).join(' · ')}`;
  return `${head}\n\n${lines.join('\n')}\n`;
}

module.exports = { renderSession };
