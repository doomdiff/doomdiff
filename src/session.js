'use strict';
// `doomdiff session`: what each prompt of a Claude Code session changed, read
// from the snapshots the plugin's hooks recorded. Facts only, no model calls.
//
// Snapshots are taken when each prompt ends (Stop), plus one at session start.
// So a prompt's changes run from the end of the previous prompt to the end of
// this one, and include anything that happened in between: hand edits,
// background agents. The report says so.
//
// A prompt that never got a Stop is "ended, unknown how". With no snapshot
// after it, its changes cannot be separated from the next prompt's; the report
// shows both prompts over one change list and says that is why.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { git, parseDiff, readAtCommit, grepImportLines } = require('./git');
const { UserError } = require('./errors');
const store = require('./plugin/store');
const { Resolver } = require('./resolve');
const { buildGraph, unreadFiles } = require('./graph');
const { removedFiles, stillImported, filesWorthReading } = require('./checks/stillImported');
const { quietAdditions, BASE_FILES } = require('./checks/quietAdditions');

// Folders the plugin may have written to.
function dataDirs(explicit) {
  if (explicit) return [path.resolve(explicit)];
  const out = [];
  if (process.env.CLAUDE_PLUGIN_DATA) out.push(process.env.CLAUDE_PLUGIN_DATA);
  const base = path.join(os.homedir(), '.claude', 'plugins', 'data');
  try {
    for (const n of fs.readdirSync(base)) if (/^doomdiff/i.test(n)) out.push(path.join(base, n));
  } catch { /* none */ }
  return [...new Set(out.map((d) => path.resolve(d)))];
}

function loadSessions(dirs) {
  const sessions = [];
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(d, 'sessions')); } catch { continue; }
    for (const n of names) {
      const dir = path.join(d, 'sessions', n);
      let text = '';
      try { text = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'); } catch { continue; }
      const events = [];
      text.split('\n').forEach((l, i) => { if (l.trim()) try { events.push({ ...JSON.parse(l), _i: i }); } catch { /* torn line */ } });
      if (!events.length) continue;
      events.sort((a, b) => a.t - b.t || a._i - b._i);
      sessions.push({ id: events[0].session_id || n, dir, events, first: events[0].t, last: events[events.length - 1].t });
    }
  }
  return sessions;
}

// The folder of the session in use now, if the plugin has recorded one today: where
// `doomdiff text` keeps its lookups. Null when there is none, and nothing is kept.
function latestSessionDir(dirs = dataDirs(null)) {
  let best = null;
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(d, 'sessions')); } catch { continue; }
    for (const n of names) {
      const dir = path.join(d, 'sessions', n);
      try { const t = fs.statSync(path.join(dir, 'events.jsonl')).mtimeMs; if (!best || t > best.t) best = { t, dir }; } catch { /* no log */ }
    }
  }
  return best && Date.now() - best.t < 864e5 ? best.dir : null;
}

async function diffTrees(root, from, to, env) {
  const r = await git(root, ['diff-tree', '-r', '-z', '--raw', '--numstat', '--find-renames', '--no-ext-diff', '--no-textconv', from, to], { env });
  return parseDiff(r.out);
}

// What one span between two snapshots changed, plus its quiet additions.
async function segmentChecks(repo, env, fromTree, toTree) {
  const changes = await diffTrees(repo.root, fromTree, toTree, env);
  let quiet = [];
  let notChecked = [];
  if (changes.length) {
    const touched = changes.some((c) => BASE_FILES.includes(c.path));
    const [atBase, atEnd] = touched
      ? await Promise.all([readAtCommit(repo.root, fromTree, BASE_FILES, { env }), readAtCommit(repo.root, toTree, BASE_FILES, { env })])
      : [new Map(), new Map()];
    const qa = quietAdditions({ root: repo.root, changes, atBase, readNow: (p) => (atEnd.has(p) ? atEnd.get(p) : null) });
    quiet = qa.findings;
    notChecked = qa.notChecked;
  }
  return { changes, quiet, notChecked };
}

// Removed files (Map path -> {status, renamedTo}) that something in the
// working tree imports right now.
async function danglingNow(repo, removedMap) {
  const files = await currentFiles(repo.root);
  const removed = new Map([...removedMap].filter(([p]) => !files.has(p)));
  if (!removed.size) return { still: [], dynamic: 0 };
  const lines = await grepImportLines(repo.root).result;
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(repo.root, 'package.json'), 'utf8')); } catch { /* none */ }
  const resolver = new Resolver({ root: repo.root, files, packageJson: pkg });
  const graph = await buildGraph({ root: repo.root, files, resolver, only: filesWorthReading(lines, removed) });
  return { still: stillImported(graph, removed), dynamic: graph.dynamic.length };
}

async function currentFiles(root) {
  const r = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate']);
  const files = new Set(r.out.split('\0').filter(Boolean));
  for (const f of files) if (!fs.existsSync(path.join(root, f))) files.delete(f); // deleted, not yet staged
  return files;
}

async function sessionReport({ cwd, data = null, sessionId = null, list = false }) {
  let repo;
  try { repo = await store.locateRepo(cwd); } catch { throw new UserError('not inside a git repository.'); }
  const searched = dataDirs(data);
  const all = loadSessions(searched).filter((s) => s.events.some((e) => e.key === repo.key || (e.failed && e.cwd && store.inside(e.cwd, repo.root))));
  all.sort((a, b) => b.last - a.last);
  // Written by the hook launcher when it ran but could not find node.
  let nodeMissing = null;
  for (const d of searched) {
    try { const t = fs.statSync(path.join(d, 'node-missing')).mtimeMs; if (!nodeMissing || t > nodeMissing) nodeMissing = t; } catch { /* none */ }
  }
  const base = { root: repo.root, searched, nodeMissing };
  if (!all.length) return { ...base, empty: true };
  if (list) return { ...base, list: all.map((s) => ({ id: s.id, first: s.first, last: s.last, prompts: s.events.filter((e) => e.event === 'UserPromptSubmit').length })) };
  const s = sessionId ? all.find((x) => String(x.id).startsWith(sessionId)) : all[0];
  if (!s) throw new UserError(`no session starting with '${sessionId}' recorded for this repository. See doomdiff session --list.`);

  const storeDir = path.join(s.dir, 'repos', repo.key);
  const notChecked = [];

  // --- timeline -----------------------------------------------------------
  const prompts = [];
  const segments = []; // {kind:'prompt'|'between'|'open'|'after', from, to, prompts, background, notes}
  let prev = null; // last good snapshot
  let pending = [];
  let n = 0;
  const promptById = new Map();
  for (const e of s.events) {
    if (e.event === 'UserPromptSubmit') {
      if (e.cwd && !store.inside(e.cwd, repo.root)) continue; // another repo in the same session
      const p = { n: ++n, id: e.prompt_id, t: e.t, text: e.prompt, chars: e.prompt_chars, truncated: e.truncated, stopped: false, answer: null };
      prompts.push(p); pending.push(p); promptById.set(e.prompt_id, p);
      continue;
    }
    // The hook ran but failed before it knew which repository this was.
    const failedHere = e.failed && !e.key && e.cwd && store.inside(e.cwd, repo.root);
    if (failedHere && e.event === 'SessionStart') { notChecked.push(`the session-start snapshot failed: ${e.error}`); continue; }
    if (failedHere && e.event === 'StopFailed') { const p = promptById.get(e.prompt_id); notChecked.push(`the check at the end of ${p ? `prompt ${p.n}` : 'a prompt'} failed, so no line was shown for it: ${e.error}`); continue; }
    if (e.key !== repo.key && !(failedHere && e.event === 'Stop')) continue;
    if (e.event === 'Stop') {
      let p = promptById.get(e.prompt_id);
      if (!p) { p = { n: ++n, id: e.prompt_id, t: e.t, text: null, stopped: false, answer: null }; prompts.push(p); pending.push(p); promptById.set(e.prompt_id, p); }
      p.stopped = true;
      p.stoppedAt = e.t;
      // What the hook's check of Claude's answer found. Stop can fire more than once.
      if (e.text && (e.text.findings || e.text.citations)) {
        const was = p.answer || { findings: 0, citations: 0, wrong: [] };
        p.answer = { findings: was.findings + (e.text.findings || 0), citations: was.citations + (e.text.citations || 0), wrong: [...was.wrong, ...(e.text.wrong || [])] };
      }
      if (e.error || !e.tree) { p.snapshotError = e.error || 'no snapshot'; continue; } // stays pending: folds into the next snapshot
      segments.push({ kind: 'prompt', from: prev, to: e, prompts: pending, main: p });
      prev = e; pending = [];
    } else if (e.event === 'SessionStart') {
      if (e.error || !e.tree) { notChecked.push(`the session-start snapshot failed: ${e.error || 'no snapshot'}`); continue; }
      if (prev) segments.push({ kind: pending.length ? 'prompt' : 'between', from: prev, to: e, prompts: pending, main: null, resumed: true });
      else if (pending.length) segments.push({ kind: 'prompt', from: null, to: e, prompts: pending, main: null });
      prev = e; pending = [];
    }
  }

  // "Now": snapshot the working tree as it is, into a temporary store seeded
  // from the session's scratch index. Shows prompts still open or ended without
  // a Stop, and anything changed after the last prompt ended.
  const nowStore = store.tmpStore();
  try {
    let nowTree = null;
    try {
      const seed = path.join(storeDir, 'index');
      nowTree = await store.snapshot(repo, nowStore, fs.existsSync(seed) ? seed : repo.index);
    } catch (e) {
      notChecked.push(`could not snapshot the working tree now: ${String(e.message).split('\n')[0]}`);
    }
    const nowEvent = nowTree ? { t: Date.now(), tree: nowTree, now: true } : null;
    if (nowEvent && (pending.length || prev)) {
      segments.push({ kind: pending.length ? 'open' : 'after', from: prev, to: nowEvent, prompts: pending, main: null });
    }

    const env = store.readEnv(repo, [nowStore, storeDir]);
    const firstHead = s.events.find((e) => e.key === repo.key && e.head)?.head;

    // --- per segment: changes and quiet additions -------------------------
    for (const seg of segments) {
      const prevStop = seg.from && seg.from.event === 'Stop' ? seg.from : null;
      seg.background = [...(prevStop?.background_tasks || []), ...(seg.to.background_tasks || [])]
        .filter((b, i, a) => b && a.findIndex((x) => x.id === b.id) === i);
      seg.runningAtStart = prevStop?.background_tasks || [];
      let fromTree = seg.from?.tree;
      if (!fromTree) {
        if (!firstHead) { seg.noBaseline = true; seg.changes = []; seg.quiet = []; continue; }
        fromTree = `${firstHead}^{tree}`;
        seg.baselineIsHead = firstHead.slice(0, 7);
      }
      try {
        const r = await segmentChecks(repo, env, fromTree, seg.to.tree);
        seg.changes = r.changes; seg.quiet = r.quiet;
        for (const x of r.notChecked) notChecked.push(`${label(seg)}: ${x}`);
      } catch (e) {
        seg.changes = []; seg.quiet = []; seg.diffError = String(e.message).split('\n')[0];
        continue;
      }
      // The session-start snapshot is async: if it finished after the first
      // prompt was submitted, edits made in that moment are in neither side.
      if (seg.from?.event === 'SessionStart' && seg.prompts[0] && seg.from.done && seg.prompts[0].t < seg.from.done) {
        seg.lateBaseline = true;
      }
    }

    // --- still imported: files removed by a prompt and imported now --------
    const removedBy = new Map(); // path -> {status, renamedTo, seg}
    segments.forEach((seg, i) => { for (const [p, r] of removedFiles(seg.changes || [])) removedBy.set(p, { ...r, seg: i }); });
    let still = [];
    if (removedBy.size) {
      const d = await danglingNow(repo, removedBy);
      still = d.still;
      for (const g of still) { const seg = segments[removedBy.get(g.path).seg]; (seg.still ||= []).push(g); }
      if (d.dynamic) notChecked.push(`${d.dynamic} computed import()/require() could not be followed`);
    }

    // Snapshot failures and other gaps, stated once each.
    if (nodeMissing && nodeMissing > s.last) {
      notChecked.push(`the hooks ran without node at ${new Date(nodeMissing).toISOString().slice(0, 16).replace('T', ' ')} UTC, after this session's last snapshot: later sessions were not recorded`);
    }
    for (const p of prompts) if (p.snapshotError) notChecked.push(`no snapshot at the end of prompt ${p.n} (${p.snapshotError}); its changes are counted with the next one`);
    notChecked.push('gitignored files (such as .env) are not snapshotted');
    const unread = unreadFiles(await currentFiles(repo.root));
    if (unread) notChecked.push(unread);

    return {
      ...base, session: { id: s.id, first: s.first, last: s.last }, prompts, segments: segments.map(clean), notChecked,
      stillImported: still,
    };
  } finally {
    fs.rmSync(nowStore, { recursive: true, force: true });
  }
}

function label(seg) {
  if (seg.prompts.length) return `prompt ${seg.prompts.map((p) => p.n).join(', ')}`;
  return 'between prompts';
}

const clean = (seg) => ({
  kind: seg.kind, prompts: seg.prompts, main: seg.main ? seg.main.n : null,
  from: seg.from ? { event: seg.from.event || 'now', t: seg.from.t, prompt: seg.from.prompt_id || null } : null,
  to: { event: seg.to.event || 'now', t: seg.to.t },
  changes: (seg.changes || []).map(({ srcMode, dstMode, ...c }) => c),
  quiet: seg.quiet || [], still: seg.still || [], background: seg.background || [], runningAtStart: seg.runningAtStart || [],
  baselineIsHead: seg.baselineIsHead || null, noBaseline: !!seg.noBaseline, lateBaseline: !!seg.lateBaseline,
  resumed: !!seg.resumed, diffError: seg.diffError || null,
});

const sessionHasFindings = (r) => !!r.segments && (r.segments.some((s) => s.still.length || s.quiet.length) || r.prompts.some((p) => p.answer && p.answer.findings));

// The one line shown under Claude's answer when a prompt ends ("Stop says: …").
// Counts and nouns only; null when the prompt is clean.
function promptLine({ still, quiet, background }) {
  const parts = [];
  const d = still.reduce((a, g) => a + g.importers.length, 0);
  if (d) parts.push(`${d} import${d === 1 ? '' : 's'} dangling`);
  if (quiet.length) parts.push(`${quiet.length} quiet addition${quiet.length === 1 ? '' : 's'}`);
  if (!parts.length) return null;
  if (background.length) {
    const ids = background.map((b) => String(b.id || '?').slice(0, 8));
    parts.push(`${background.length} background agent${background.length === 1 ? '' : 's'} running (${ids.join(', ')})`);
  }
  return `doomdiff: ${parts.join(' · ')}`;
}

module.exports = { latestSessionDir, sessionReport, sessionHasFindings, dataDirs, segmentChecks, danglingNow, promptLine };
