'use strict';
// Terminal report: a label column on the left, detail indented under it.
// A one-line headline first, then sections in this order, undisputable facts
// before the arguable heuristic: still imported, groups or outside scope, added/changed,
// undo, undo new files, kept, changes, not checked.

const { headlineParts } = require('./headline');

const LABEL_W = 16;
const KIND_W = 20;

function palette(on) {
  const wrap = (a, b) => (s) => (on ? `\x1b[${a}m${s}\x1b[${b}m` : s);
  return { bold: wrap(1, 22), dim: wrap(2, 22), red: wrap(31, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };
}

// The failure pattern a finding is an example of, printed at the end of its line.
const LABEL = { dangling: '[dangling reference]', scope: '[scope creep]', dependency: '[silent dependency]', config: '[quiet config change]' };
const quietLabel = (f) => (/^(?:dependency|lockfile)/.test(f.kind) ? LABEL.dependency : LABEL.config);

const q = (v) => JSON.stringify(v);
const delta = (f) => (f.binary ? 'binary' : f.added === undefined ? '' : `+${f.added} −${f.removed}`);

function describeQuiet(f) {
  if (f.kind.startsWith('dependency')) {
    const ver = f.kind === 'dependency changed' ? `${f.from} → ${f.to}` : f.to ?? f.from;
    return `${f.name} ${ver}  (${f.field})`;
  }
  if (f.kind === 'script added') return `${f.name}: ${q(f.to)}`;
  if (f.kind === 'script removed') return `${f.name}: ${q(f.from)}`;
  if (f.kind === 'script changed') return `${f.name}: ${q(f.from)} → ${q(f.to)}`;
  if (f.kind === 'package.json fields') return `changed: ${f.fields.join(', ')}`;
  if (f.kind === 'lockfile') {
    const parts = [];
    if (f.added) parts.push(`${f.added} added`);
    if (f.removed) parts.push(`${f.removed} removed`);
    if (f.versions) parts.push(`${f.versions} version${f.versions === 1 ? '' : 's'} changed`);
    return `${f.file}  packages: ${parts.join(', ')}`;
  }
  if (f.kind === 'lockfile version') return `${f.name} ${f.from} → ${f.to}  (${f.note})`;
  // sensitive path
  const what = f.status === 'renamed' ? `renamed from ${f.oldPath}` : f.status;
  return `${f.file}  ${what}${delta(f) ? `  ${delta(f)}` : ''}`;
}

function renderText(report, { color = false, verbose = false } = {}) {
  const c = palette(color);
  const lines = [];
  const section = (label, rows, paint) => {
    if (!rows.length) return;
    if (lines.length) lines.push('');
    rows.forEach((r, i) => lines.push((i === 0 ? paint(c.bold(label.padEnd(LABEL_W))) : ' '.repeat(LABEL_W)) + r));
  };

  const still = [];
  for (const g of report.stillImported) {
    const what = g.status === 'renamed' ? `renamed → ${g.renamedTo}` : 'deleted';
    still.push(`${c.bold(g.path)}  ${c.dim(what)}  ${c.dim(LABEL.dangling)}`);
    for (const imp of g.importers) still.push(`  ← ${imp.file}:${imp.line}  ${c.dim(`'${imp.spec}'`)}`);
  }
  section('still imported', still, c.red);

  // Commit groups (only when no task resolved). A reading aid, never scope.
  if (report.groups) {
    const g = report.groups;
    if (g.single) {
      section('groups', [g.single], c.cyan);
    } else {
      const total = g.groups.length + (g.collapsed ? g.collapsed.groups : 0);
      const label = (x) => (x.subject !== null ? `"${x.subject.length > 46 ? `${x.subject.slice(0, 45)}…` : x.subject}"` : `(${x.label})`);
      const w = Math.min(48, Math.max(...g.groups.map((x) => label(x).length)));
      const nw = Math.max(...g.groups.map((x) => String(x.files.length).length));
      const rows = [`${total} groups of changes on this branch, by the commit each file first appeared in`];
      for (const x of g.groups) {
        rows.push(`${label(x).padEnd(w)}  ${String(x.files.length).padStart(nw)} file${x.files.length === 1 ? ' ' : 's'}  ${x.short || ''}`.trimEnd());
        if (x.connectsToNothing) rows.push(c.yellow('  connects to nothing else in the branch'));
      }
      if (g.collapsed) rows.push(c.dim(`+ ${g.collapsed.groups} smaller group${g.collapsed.groups === 1 ? '' : 's'} (${g.collapsed.files} file${g.collapsed.files === 1 ? '' : 's'})`));
      section('groups', rows, c.cyan);
    }
  }

  if (report.outsideScope && report.outsideScope.outside.length) {
    const os = report.outsideScope;
    const byToken = new Map();
    for (const { file, token } of os.seeds) {
      if (!byToken.has(token)) byToken.set(token, []);
      byToken.get(token).push(file);
    }
    const named = [...byToken].map(([token, files]) =>
      files.length > 2 ? `'${token}' → ${files.length} files` : `'${token}' → ${files.join(', ')}`);
    const parts = [];
    if (os.inScope.named) parts.push(`${os.inScope.named} named`);
    if (os.inScope.byImport) parts.push(`${os.inScope.byImport} by import`);
    if (os.inScope.tests) parts.push(`${os.inScope.tests} test${os.inScope.tests === 1 ? '' : 's'}`);
    const inScopeTotal = os.inScope.named + os.inScope.byImport + os.inScope.tests;
    const w = Math.min(48, Math.max(...os.outside.map((ch) => ch.path.length)));
    section('outside scope', [
      c.dim(`task: ${named.join('; ')}`),
      c.dim(`in scope: ${inScopeTotal} changed file${inScopeTotal === 1 ? '' : 's'}${parts.length ? ` (${parts.join(', ')})` : ''}`),
      ...os.outside.map((ch) => {
        const what = ch.status === 'renamed' ? `renamed from ${ch.oldPath}` : ch.status;
        return `${ch.path.padEnd(w)}  ${what}${delta(ch) ? `  ${c.dim(delta(ch))}` : ''}  ${c.dim(LABEL.scope)}`;
      }),
    ], c.yellow);
  }


  section(
    'added/changed',
    report.quietAdditions.map((f) => `${f.kind.padEnd(KIND_W)}${describeQuiet(f)}  ${c.dim(quietLabel(f))}`),
    c.yellow
  );

  // Undo: never run by doomdiff. Recoverable commands first; the one that deletes
  // files sits apart under its own warning.
  if (report.undo) {
    const u = report.undo;
    const rows = u.safe.map((cmd) => cmd.text);
    if (u.recover) {
      rows.push(c.dim(u.recover.from === 'stash'
        ? `the stash holds the previous contents; if it fails, stop there. To get them back: ${u.recover.text}${u.recover.number ? '  (stash@{0} if you did not run the new-files stash below)' : ''}`
        : `nothing in these files is uncommitted now, so the stash has nothing to save. To get them back: ${u.recover.text}`));
    }
    section('undo', rows, c.cyan);
    if (report.undo.destructive) {
      const n = report.undo.deletes;
      const these = `${n} file${n === 1 ? '' : 's'} this session added`;
      const out = [];
      if (u.saveNew) out.push(c.red(`deletes ${these}. Run the stash first, and stop if it fails: git clean on its own cannot be undone.`), u.saveNew.text);
      else if (u.unsaved) out.push(c.red(`deletes ${these}. This cannot be undone${u.unsaved < n ? ` for ${u.unsaved} of them` : ''}.`));
      else out.push(c.red(`deletes ${these}. ${n === 1 ? 'It is' : 'They are'} committed on this branch, so git keeps a copy.`));
      out.push(u.destructive.text);
      if (u.recoverNew) out.push(c.dim(`to get them back: ${u.recoverNew.text}`));
      section('undo new files', out, c.red);
    }
    // Out-of-scope files left out of the undo, each with the reason.
    const kept = [];
    for (const k of report.undo.kept || []) {
      kept.push(c.bold(k.file));
      const groups = { 'in scope': [], kept: [], unresolved: [] };
      for (const i of k.importers) if (!groups[i.via].includes(i.file)) groups[i.via].push(i.file);
      const why = [];
      if (groups['in scope'].length) why.push(`imported by ${groups['in scope'].join(', ')}, in scope`);
      if (groups.kept.length) why.push(`imported by ${groups.kept.join(', ')}, also kept`);
      if (groups.unresolved.length) why.push(`possibly imported by ${groups.unresolved.join(', ')} (import could not be resolved)`);
      kept.push(c.dim(`  kept out of undo: ${why.join('; ')}`));
    }
    section('kept', kept, c.cyan);
  }

  // The change set is data, not a finding: full list only with --verbose, and a
  // one-line summary only when something else is already being reported, so a
  // quiet run stays silent.
  if (verbose) {
    section(
      'changes',
      report.changes.map((ch) => {
        const name = ch.status === 'renamed' ? `${ch.oldPath} → ${ch.path}` : ch.path;
        return `${ch.status.padEnd(10)}${name}${delta(ch) ? `  ${c.dim(delta(ch))}` : ''}`;
      }),
      c.cyan
    );
  } else if ((lines.length || report.notChecked.length) && report.changes.length) {
    let add = 0;
    let del = 0;
    for (const ch of report.changes) { add += ch.added || 0; del += ch.removed || 0; }
    const n = report.changes.length;
    section('changes', [`${n} file${n === 1 ? '' : 's'}  +${add} −${del}   ${c.dim('(--verbose to list)')}`], c.cyan);
  }

  // An entry may span lines (a finding plus what to do about it).
  section('not checked', report.notChecked.flatMap((n) => n.split('\n')).map((n) => c.dim(n)), (s) => s);
  if (!lines.length) return '';
  const head = `${c.bold('doomdiff'.padEnd(LABEL_W))}${headlineParts(report).join(' · ')}`;
  return `${head}\n\n${lines.join('\n')}\n`;
}

module.exports = { renderText, palette, describeQuiet, quietLabel, LABEL, delta, LABEL_W, KIND_W };
