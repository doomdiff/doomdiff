#!/usr/bin/env node
'use strict';
// doomdiff: what an AI coding session actually changed, from git and the file
// system only. `doomdiff text` checks the figures and citations in a document and
// is the one command that can use the network. No model calls, now or later.
//
// Exit codes: 0 nothing found (silent, or only "not checked" lines)
//             1 findings
//             2 error (bad ref, not a git repo, bad arguments)

// More threads for parallel file reads; must be set before any async fs call.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

const { analyse, hasFindings } = require('./src/run');
const { renderText } = require('./src/report/text');
const { renderJson } = require('./src/report/json');
const { UserError } = require('./src/errors');
const { HELP } = require('./src/help');

function parseArgs(argv) {
  const opts = { since: 'main', task: null, verbose: false, timing: false, json: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UserError(`${flag} needs a value`);
      return argv[++i];
    };
    switch (flag) {
      case '--since': opts.since = value(); break;
      case '--task':
        opts.task = value();
        if (!opts.task.trim()) throw new UserError('--task is empty');
        break;
      case '--verbose': case '-v': opts.verbose = true; break;
      case '--timing': opts.timing = true; break;
      case '--json': opts.json = true; break;
      case '--help': case '-h': opts.help = true; break;
      case '--version': opts.version = true; break;
      default: throw new UserError(`unknown argument '${a}'. See doomdiff --help.`);
    }
  }
  return opts;
}

function parseSessionArgs(argv) {
  const opts = { list: false, session: null, data: null, verbose: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UserError(`${flag} needs a value`);
      return argv[++i];
    };
    switch (flag) {
      case '--list': opts.list = true; break;
      case '--session': opts.session = value(); break;
      case '--data': opts.data = value(); break;
      case '--verbose': case '-v': opts.verbose = true; break;
      case '--json': opts.json = true; break;
      default: throw new UserError(`unknown argument '${a}' for doomdiff session. See doomdiff --help.`);
    }
  }
  return opts;
}

// `doomdiff session`: the per-prompt report from the plugin's snapshots.
// Exit codes: 0 recorded, nothing found; 1 findings; 2 error or nothing recorded.
async function session(argv) {
  const { sessionReport, sessionHasFindings } = require('./src/session');
  const { renderSession } = require('./src/report/sessionText');
  const opts = parseSessionArgs(argv);
  const r = await sessionReport({ cwd: process.cwd(), data: opts.data, sessionId: opts.session, list: opts.list });
  if (opts.json) process.stdout.write(`${JSON.stringify({ tool: 'doomdiff', version: require('./package.json').version, schema: 1, ...r }, null, 2)}\n`);
  else process.stdout.write(renderSession(r, { color: process.stdout.isTTY && !process.env.NO_COLOR, verbose: opts.verbose }));
  process.exitCode = r.empty ? 2 : sessionHasFindings(r) ? 1 : 0;
}

function parseTextArgs(argv) {
  const opts = { file: null, offline: false, verbose: false, json: false };
  for (const a of argv) {
    if (a === '--offline') opts.offline = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('-') && a !== '-') throw new UserError(`unknown argument '${a}' for doomdiff text. See doomdiff --help.`);
    else if (opts.file !== null) throw new UserError('doomdiff text checks one file at a time.');
    else opts.file = a;
  }
  return opts;
}

// Windows PowerShell saves redirected output as UTF-16.
function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  return buf.toString('utf8');
}

// `doomdiff text <file>`, or piped text: the figures and citations in a document.
// Exit codes: 0 nothing wrong found; 1 findings; 2 error.
async function text(argv) {
  const fs = require('fs');
  const { checkText, renderReport, renderTextJson, textHasFindings } = require('./src/text/report');
  const { openCache } = require('./src/text/citations');
  const { latestSessionDir } = require('./src/session');
  const opts = parseTextArgs(argv);
  let buf;
  if (opts.file && opts.file !== '-') {
    try { buf = fs.readFileSync(opts.file); } catch (e) {
      throw new UserError(e.code === 'ENOENT' ? `no such file: ${opts.file}` : e.code === 'EISDIR' ? `${opts.file} is a folder, not a file` : `could not read ${opts.file}: ${e.code}`);
    }
  } else {
    if (process.stdin.isTTY) throw new UserError('give a file, or pipe text in: doomdiff text report.md');
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    buf = Buffer.concat(chunks);
  }
  const source = decodeText(buf);
  if (source.includes('\0')) throw new UserError(`${opts.file || 'the piped input'} is not a text file.`);
  const name = opts.file && opts.file !== '-' ? opts.file : 'stdin';
  const r = await checkText(source, { offline: opts.offline, cache: openCache(opts.offline ? null : latestSessionDir()) });
  process.stdout.write(opts.json ? renderTextJson(r, { name }) : renderReport(r, { name, color: process.stdout.isTTY && !process.env.NO_COLOR, verbose: opts.verbose }));
  process.exitCode = textHasFindings(r) ? 1 : 0;
}

async function main() {
  let opts;
  try {
    if (process.argv[2] === 'text') { await text(process.argv.slice(3)); return; }
    if (process.argv[2] === 'session') { await session(process.argv.slice(3)); return; }
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) { process.stdout.write(HELP); return; }
    if (opts.version) { process.stdout.write(`${require('./package.json').version}\n`); return; }
    const { report, timing } = await analyse({ cwd: process.cwd(), since: opts.since, task: opts.task });
    if (opts.json) {
      process.stdout.write(renderJson(report, { hasFindings: hasFindings(report), task: opts.task, timing: opts.timing ? timing : null }));
    } else {
      const color = process.stdout.isTTY && !process.env.NO_COLOR;
      process.stdout.write(renderText(report, { color, verbose: opts.verbose }));
    }
    if (opts.timing) {
      const parts = timing.marks.map((m) => `${m.label} ${m.ms.toFixed(0)}ms`).join(', ');
      const wall = performance.now();
      process.stderr.write(`doomdiff: ${wall.toFixed(0)}ms since node started; checks ${timing.totalMs.toFixed(0)}ms (${parts}); ${report.stats.files} files in tree\n`);
    }
    process.exitCode = hasFindings(report) ? 1 : 0;
  } catch (err) {
    if (err instanceof UserError) {
      process.stderr.write(`doomdiff: ${err.message}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`doomdiff: internal error\n${err.stack}\n`);
      process.exitCode = 2;
    }
  }
}

main();
