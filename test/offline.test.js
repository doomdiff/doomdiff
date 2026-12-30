'use strict';
// offline.js has to fail a run whose tests all pass while something quietly reached out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomdiff-guard-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const offline = (name, body) => {
  const f = path.join(dir, `${name}.test.js`);
  fs.writeFileSync(f, `const test = require("node:test"); const { spawnSync } = require("child_process");\ntest("passes", async () => { ${body} });\n`);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'offline.js'), f], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};

test('each way out is caught, though the test that did it passes', () => {
  // Reserved names and addresses: they lead nowhere even if the guard failed.
  for (const [name, body, seen] of [
    ['fetch', 'await fetch("https://doomdiff.invalid/x").catch(() => {});', /fetch https:\/\/doomdiff\.invalid\/x/],
    ['socket', 'await new Promise((ok) => require("net").connect(9, "192.0.2.1").on("error", ok).on("close", ok));', /connect to 192\.0\.2\.1:9/],
    ['lookup', 'await new Promise((ok) => require("dns").lookup("doomdiff.invalid", ok));', /look up doomdiff\.invalid/],
    ['child', 'spawnSync(process.execPath, ["-e", "fetch(\'https://doomdiff.invalid/y\').catch(() => {})"]);', /doomdiff\.invalid\/y/],
    ['git', 'spawnSync("git", ["ls-remote", "https://doomdiff.invalid/x.git"]);', /git: .*https/],
  ]) {
    const r = offline(name, body);
    assert.match(r.out, /pass 1/, name);
    assert.match(r.out, seen, name);
    assert.match(r.out, /NETWORK: \d+ attempts? to reach out/, name);
    assert.strictEqual(r.status, 1, name);
  }
});

test('a run that stays inside passes', () => {
  const r = offline('quiet', 'spawnSync("git", ["--version"]);');
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /network: no attempt to reach out/);
});
