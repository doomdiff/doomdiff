#!/usr/bin/env node
'use strict';
// The Claude Code plugin's hook. One script for every event; the event name is
// in the payload. It never blocks and always exits 0. It prints nothing, except
// on Stop when the prompt that just ended has a finding: then one JSON line with
// a systemMessage, which Claude Code shows under the answer as
// "Stop says: doomdiff: 1 import dangling · 1 quiet addition". Clean prompt:
// nothing. If Claude's answer itself has a wrong calculation, the same line says
// so: "1 arithmetic drift: 128 + 94 = 232, should be 222". Citations are mentioned
// beside something wrong, and on their own only once a session. That check is
// offline; the hook never uses the network. Files in languages doomdiff cannot read
// are mentioned once a session too, at the first prompt that changes files.
// (stdout from UserPromptSubmit or SessionStart would go to Claude's
// context, so those never print.) Every failure is written to the session log
// so `doomdiff session` can say what was not recorded.
//
//   SessionStart      (async) snapshot: the baseline for the first prompt;
//                     also removes session folders older than 14 days
//   UserPromptSubmit  (async) records the prompt id and the first 500
//                     characters of the prompt text. No git, no snapshot.
//   Stop              snapshot at the end of each prompt, with the background
//                     tasks Claude Code reports as still running
//
// No model calls.

const fs = require('fs');
const path = require('path');
const store = require('./store');

const pick = (t) => ({ id: t.id, type: t.type, status: t.status, description: t.description, agent_type: t.agent_type });

// ms since this node process started; node's own startup is not in `t`.
const sinceStart = () => Math.round(performance.now());

async function main() {
  const startedAfter = sinceStart();
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const data = process.env.CLAUDE_PLUGIN_DATA;
  if (!data) return; // not running as a plugin: nowhere to write
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }
  if (payload.agent_id) return; // inside a subagent: its work belongs to the parent prompt

  const event = payload.hook_event_name;
  const dir = store.sessionDir(data, payload.session_id);
  fs.mkdirSync(dir, { recursive: true });
  const t = Date.now();
  const log = (extra) => fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({
    v: 1, t, event, session_id: payload.session_id, prompt_id: payload.prompt_id || null, cwd: payload.cwd || null, ...extra,
  }) + '\n');

  if (event === 'UserPromptSubmit') {
    const text = typeof payload.prompt === 'string' ? payload.prompt : '';
    log({ prompt: text.slice(0, store.PROMPT_CHARS), prompt_chars: text.length, truncated: text.length > store.PROMPT_CHARS });
    return;
  }
  if (event !== 'Stop' && event !== 'SessionStart') return;

  const extra = event === 'Stop'
    ? { background_tasks: (Array.isArray(payload.background_tasks) ? payload.background_tasks : []).map(pick) }
    : { source: payload.source || null };
  if (event === 'SessionStart') store.sweep(data, dir);

  // Claude's answer is read while git is already working on the snapshot. The
  // answer itself is never stored.
  const locating = store.locateRepo(payload.cwd || process.cwd());
  locating.catch(() => {});
  let said = null;
  const textAt = performance.now();
  if (event === 'Stop') try { said = require('../text/report').inlineText(payload.last_assistant_message); } catch { /* best effort */ }
  if (event === 'Stop') extra.text = { ms: Math.round(performance.now() - textAt), findings: said ? said.findings : 0, citations: said ? said.citations : 0 };
  const toldFile = path.join(dir, 'citations-told'); // once per session
  const unreadTold = path.join(dir, 'languages-told'); // once per session too
  const speak = (code, unread = null) => {
    if (!code && !said && !unread) return null;
    const out = require('../text/report').inlineLine({ code, said, told: fs.existsSync(toldFile), unread });
    if (!out) return null;
    if (unread) try { fs.writeFileSync(unreadTold, ''); } catch { /* it would only be said again */ }
    if (out.teach) try { fs.writeFileSync(toldFile, ''); } catch { /* it would only be said again */ }
    // Wait for the write: process.exit right after could cut it off on a pipe.
    return new Promise((done) => process.stdout.write(JSON.stringify({ systemMessage: out.line }), done));
  };

  let repo;
  try {
    repo = await locating;
  } catch {
    log({ ...extra, not_a_repo: true });
    await speak(null);
    return;
  }
  const s = path.join(dir, 'repos', repo.key);
  const prev = event === 'Stop' ? previousSnapshot(dir, repo.key) : null;
  let tree;
  try {
    fs.mkdirSync(s, { recursive: true });
    const meta = path.join(s, 'repo.json');
    if (!fs.existsSync(meta)) fs.writeFileSync(meta, JSON.stringify({ root: repo.root }));
    let h;
    [tree, h] = await Promise.all([store.snapshot(repo, s), store.head(repo.root)]);
    // unchanged: the working tree is identical to the previous snapshot, so the
    // prompt changed no files and there is nothing to check (most prompts:
    // questions, explanations, reading code). Logged so real sessions show how
    // often it happens; `done - t` is what the hook cost.
    const unchanged = !!prev && prev.tree === tree;
    log({ ...extra, key: repo.key, root: repo.root, tree, head: h, unchanged, done: Date.now(), node_start_ms: startedAfter, node_ms: sinceStart() });
    if (unchanged) { await speak(null); return; }
  } catch (e) {
    log({ ...extra, key: repo.key, root: repo.root, error: String(e.message || e).split('\n')[0].slice(0, 300) });
    await speak(null);
    return;
  }
  if (!prev) { await speak(null); return; } // nothing to compare the code with

  // The prompt that just ended: what changed since the previous snapshot.
  let codeLine = null;
  let unread = null;
  try {
    const { segmentChecks, danglingNow, promptLine } = require('../session');
    const { removedFiles } = require('../checks/stillImported');
    const { countUnread } = require('../graph');
    const { git } = require('../git');
    const env = store.readEnv(repo, [s]);
    // The whole snapshot is listed once a session; after that, only new changes can
    // bring in a language that was not there.
    const noneSeen = path.join(s, 'languages-none');
    const listing = !fs.existsSync(unreadTold) && !fs.existsSync(noneSeen)
      ? git(repo.root, ['ls-tree', '-r', '-z', '--name-only', tree], { env }).then((r) => r.out.split('\0'), () => null)
      : null;
    const seg = await segmentChecks(repo, env, prev.tree, tree);
    if (!fs.existsSync(unreadTold)) {
      const listed = await listing;
      unread = countUnread(listed || seg.changes.filter((c) => c.status !== 'deleted').map((c) => c.path));
      if (listed && !unread) fs.writeFileSync(noneSeen, '');
    }
    const removed = removedFiles(seg.changes);
    const { still } = removed.size ? await danglingNow(repo, removed) : { still: [] };
    const background = [...(prev.background_tasks || []), ...extra.background_tasks].filter((b, i, a) => a.findIndex((x) => x.id === b.id) === i);
    const line = promptLine({ still, quiet: seg.quiet, background });
    // What the whole hook cost inside node, checks included (the git launcher
    // before node starts is not measurable from here).
    fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ v: 1, t: Date.now(), event: 'StopChecked', session_id: payload.session_id, prompt_id: payload.prompt_id || null, said: !!(line || unread || (said && said.wrong)), node_ms: sinceStart() }) + '\n');
    if (line) codeLine = line.replace(/^doomdiff: /, '');
  } catch { /* the snapshot is recorded; the inline line is best effort */ }
  await speak(codeLine, unread);
}

// The last good snapshot of this repo in this session's log.
function previousSnapshot(dir, key) {
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'); } catch { return null; }
  let best = null;
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { const e = JSON.parse(l); if (e.key === key && e.tree && (!best || e.t >= best.t)) best = e; } catch { /* torn line */ }
  }
  return best;
}

main().catch(() => {}).finally(() => process.exit(0));
