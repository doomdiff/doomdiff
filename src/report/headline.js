'use strict';
// The one-line summary at the top of the report. Counts and nouns only: no
// verdicts, no adjectives. At most three facts, in fixed priority:
//   1. dangling imports  2. files outside scope  3. quiet additions (one count)
// "· N more" if more categories ever have findings. "N not checked" appears only
// when there are no findings at all. The breakdown is in the sections below.

const MAX = 3;
const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function headlineParts(report) {
  const findings = [];

  const dangling = report.stillImported.reduce((n, g) => n + g.importers.length, 0);
  if (dangling) findings.push(`${pl(dangling, 'import', 'imports')} dangling`);

  const os = report.outsideScope;
  if (os && os.outside.length) findings.push(`${os.outside.length} of ${report.changes.length} files outside scope`);

  if (report.quietAdditions.length) findings.push(pl(report.quietAdditions.length, 'quiet addition', 'quiet additions'));

  if (!findings.length) {
    // Groups are not findings, but when they are the report, count them.
    const out = [];
    const g = report.groups;
    if (g && !g.single) {
      const total = g.groups.length + (g.collapsed ? g.collapsed.groups : 0);
      out.push(pl(total, 'commit group', 'commit groups'));
      const loners = g.groups.filter((x) => x.connectsToNothing).length;
      if (loners) out.push(`${loners} connect${loners === 1 ? 's' : ''} to nothing else`);
    }
    if (report.notChecked.length) out.push(`${report.notChecked.length} not checked`);
    return out;
  }
  const shown = findings.slice(0, MAX);
  if (findings.length > MAX) shown.push(`${findings.length - MAX} more`);
  return shown;
}

module.exports = { headlineParts };
