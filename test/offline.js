'use strict';
// Runs the test suite with the network cut off:
//
//   npm run test:offline                     every test
//   node test/offline.js test/undo.test.js   some of them
//
// Blocking alone is not enough: code that swallows the error would still pass, which
// is how a git fetch inside the plugin's hook went unnoticed. So every attempt is also
// written down, and one attempt fails the run even when every test passed.
//
//   node   offline-guard.js is loaded into every node process the tests start (npm
//          included). It refuses every connection and name lookup.
//   git    may only use the file transport, and records every process it starts. A
//          fetch git decides on by itself, for objects a partial clone lacks, counts
//          as an attempt even when the "remote" is a folder.
//
// Any other program is not covered. The tests start only node, npm and git.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function attempts(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const line of text.split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.guard) out.push(`${e.guard}\n      from ${e.from}`);
      else if (e.event === 'child_start' && Array.isArray(e.argv) && (e.argv.includes('fetch.negotiationAlgorithm=noop') || /(?:^|[\\/])ssh(?:\.exe)?$|remote-(?:https?|ftps?)/.test(e.argv.join(' ')))) out.push(`git: ${e.argv.join(' ').slice(0, 160)}`);
      else if (e.event === 'error' && /transport '.*' not allowed/.test(e.msg || '')) out.push(`git: ${e.msg}`);
    }
  }
  return out;
}

function main(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-offline-'));
  const guard = path.join(__dirname, 'offline-guard.js').replace(/\\/g, '/');
  const env = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${guard}"`.trim(),
    DOOMDIFF_OFFLINE_LOG: path.join(dir, 'node.jsonl'),
    GIT_TRACE2_EVENT: dir,
    GIT_ALLOW_PROTOCOL: 'file',
  };
  delete env.NODE_TEST_CONTEXT; // set when a test runs this file: it would silence the inner run
  try {
    const all = files.length ? files : fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).map((f) => path.join(__dirname, f));
    const r = spawnSync(process.execPath, ['--test', ...all], { stdio: 'inherit', env });
    const traces = fs.readdirSync(dir).filter((f) => f !== 'node.jsonl').length;
    const tried = attempts(dir);
    if (tried.length) {
      console.log(`\nNETWORK: ${tried.length} attempt${tried.length === 1 ? '' : 's'} to reach out, all blocked. The run fails.`);
      const count = new Map();
      for (const t of tried) count.set(t, (count.get(t) || 0) + 1);
      for (const [t, n] of count) console.log(`  ${n} x ${t}`);
    } else console.log(`\nnetwork: no attempt to reach out, by node or by any of ${traces} git processes`);
    return tried.length || r.status ? 1 : 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
