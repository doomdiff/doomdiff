'use strict';
// Machine-readable report. Unlike the text report this always prints, even
// when there is nothing to say: an empty stdout is awkward to parse. `status`
// carries what silence means in the text report.

const { headlineParts } = require('./headline');
const { version } = require('../../package.json');

function renderJson(report, { hasFindings, task = null, timing = null }) {
  const status = hasFindings ? 'findings' : report.notChecked.length ? 'not-fully-checked' : 'clean';
  const out = {
    tool: 'doomdiff',
    version,
    schema: 1,
    status,
    headline: headlineParts(report),
    base: report.base,
    root: report.root,
    stillImported: report.stillImported,
    groups: report.groups,
    outsideScope: report.outsideScope ? { task, ...report.outsideScope } : null,
    quietAdditions: report.quietAdditions,
    undo: report.undo
      ? {
          neverRun: true,
          safe: report.undo.safe,
          recover: report.undo.recover,
          saveNew: report.undo.saveNew,
          recoverNew: report.undo.recoverNew,
          heldBack: report.undo.heldBack,
          kept: report.undo.kept,
          destructive: report.undo.destructive
            ? { ...report.undo.destructive, deletes: report.undo.deletes, warning: report.undo.saveNew ? 'deletes files this session added; run saveNew first, or it cannot be undone' : report.undo.unsaved ? 'deletes files this session added; cannot be undone' : 'deletes files this session added; they are committed on this branch' }
            : null,
        }
      : null,
    changes: report.changes.map(({ srcMode, dstMode, ...c }) => c),
    notChecked: report.notChecked,
    stats: report.stats,
  };
  if (timing) out.timing = { totalMs: Math.round(timing.totalMs), steps: timing.marks.map((m) => ({ step: m.label, ms: Math.round(m.ms) })) };
  return `${JSON.stringify(out, null, 2)}\n`;
}

module.exports = { renderJson };
