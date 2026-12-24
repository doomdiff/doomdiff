'use strict';
// Turns an import specifier into a repo file, the way TypeScript / bundlers
// mostly would: relative paths, extension and index probing, the TS habit of
// writing './foo.js' for foo.ts, tsconfig/jsconfig `baseUrl` + `paths`.
// Package imports are classified, not resolved.

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { stripComments } = require('./imports');

const P = path.posix;
const TRY_EXT = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'];
const JS_TO_TS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const BUILTINS = new Set(builtinModules);
const TSCONFIG_RE = /^(tsconfig[^/]*|jsconfig)\.json$/;

function candidatesFor(p) {
  const out = [];
  if (p) {
    out.push(p);
    const ext = P.extname(p);
    if (JS_TO_TS[ext]) for (const e of JS_TO_TS[ext]) out.push(p.slice(0, -ext.length) + e);
    for (const e of TRY_EXT) out.push(p + e);
  }
  const prefix = p ? `${p}/index` : 'index';
  for (const e of TRY_EXT) out.push(prefix + e);
  return out;
}

function parseJsonc(text) {
  return JSON.parse(stripComments(text).replace(/,(\s*[}\]])/g, '$1'));
}

// Follow `extends` (relative files, and packages under root node_modules).
function readTsconfig(root, rel, depth = 0) {
  if (depth > 8) return {};
  let json;
  try {
    json = parseJsonc(fs.readFileSync(path.join(root, rel), 'utf8'));
  } catch {
    return { error: rel };
  }
  const dir = P.dirname(rel) === '.' ? '' : P.dirname(rel);
  let result = {};
  const ext = [].concat(json.extends || []);
  for (const e of ext) {
    if (typeof e !== 'string') continue;
    let target;
    if (e.startsWith('.')) target = P.normalize(P.join(dir, e));
    else target = P.join('node_modules', e);
    const options = [target, `${target}.json`, P.join(target, 'tsconfig.json')];
    const found = options.find((o) => !o.startsWith('..') && fs.existsSync(path.join(root, o)) && fs.statSync(path.join(root, o)).isFile());
    if (found) result = { ...result, ...readTsconfig(root, found, depth + 1) };
  }
  const co = json.compilerOptions || {};
  if (typeof co.baseUrl === 'string') result.baseUrl = P.normalize(P.join(dir, co.baseUrl)).replace(/^\.$/, '');
  if (co.paths && typeof co.paths === 'object') {
    result.paths = co.paths;
    result.pathsDir = dir;
  }
  return result;
}

class Resolver {
  constructor({ root, files, packageJson }) {
    this.root = root;
    this.files = files; // Set of repo-relative paths that exist now
    this.deps = new Set();
    for (const f of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const n of Object.keys((packageJson && packageJson[f]) || {})) this.deps.add(n);
    }
    this.installed = new Map();
    this.configErrors = [];
    this.nestedAliasConfigs = [];
    this.aliases = []; // { prefix, suffix, exact, targets: [repo-relative with *] }
    this.baseUrls = [];
    this._loadConfigs();
  }

  _loadConfigs() {
    for (const f of this.files) {
      if (f.includes('/')) {
        if (TSCONFIG_RE.test(P.basename(f)) && !f.includes('node_modules/')) {
          try {
            if (fs.readFileSync(path.join(this.root, f), 'utf8').includes('"paths"')) this.nestedAliasConfigs.push(f);
          } catch { /* unreadable: ignore */ }
        }
        continue;
      }
      if (!TSCONFIG_RE.test(f)) continue;
      const cfg = readTsconfig(this.root, f);
      if (cfg.error) { this.configErrors.push(f); continue; }
      if (cfg.baseUrl !== undefined && !this.baseUrls.includes(cfg.baseUrl)) this.baseUrls.push(cfg.baseUrl);
      if (cfg.paths) {
        const base = cfg.baseUrl !== undefined ? cfg.baseUrl : cfg.pathsDir;
        for (const [pattern, targets] of Object.entries(cfg.paths)) {
          if (!Array.isArray(targets)) continue;
          const star = pattern.indexOf('*');
          this.aliases.push({
            pattern,
            prefix: star === -1 ? pattern : pattern.slice(0, star),
            suffix: star === -1 ? '' : pattern.slice(star + 1),
            exact: star === -1,
            targets: targets.map((t) => P.normalize(P.join(base, t))),
          });
        }
      }
    }
    this.aliases.sort((a, b) => b.prefix.length - a.prefix.length);
  }

  _isInstalled(name) {
    if (!this.installed.has(name)) this.installed.set(name, fs.existsSync(path.join(this.root, 'node_modules', name)));
    return this.installed.get(name);
  }

  /**
   * @returns {{kind:'relative'|'alias'|'baseUrl'|'package'|'builtin'|'outside'|'unknown', resolved:string|null, candidates:string[]}}
   */
  resolve(rawSpec, fromFile) {
    if (rawSpec.startsWith('#')) return { kind: 'unknown', resolved: null, candidates: [] };
    const spec = rawSpec.replace(/[?#].*$/, '');
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const joined = spec.startsWith('/') ? spec.slice(1) : P.join(P.dirname(fromFile), spec);
      let p = P.normalize(joined);
      if (p === '..' || p.startsWith('../')) return { kind: 'outside', resolved: null, candidates: [] };
      if (p === '.' || p === './') p = '';
      p = p.replace(/\/$/, '');
      const candidates = candidatesFor(p);
      return { kind: 'relative', resolved: candidates.find((c) => this.files.has(c)) || null, candidates };
    }
    if (spec.startsWith('node:') || BUILTINS.has(spec.split('/')[0])) return { kind: 'builtin', resolved: null, candidates: [] };

    const candidates = [];
    let aliasMatched = false;
    for (const a of this.aliases) {
      let captured;
      if (a.exact) {
        if (spec !== a.prefix) continue;
        captured = '';
      } else {
        if (!spec.startsWith(a.prefix) || !spec.endsWith(a.suffix) || spec.length < a.prefix.length + a.suffix.length) continue;
        captured = spec.slice(a.prefix.length, spec.length - a.suffix.length);
      }
      aliasMatched = true;
      for (const t of a.targets) candidates.push(...candidatesFor(t.replace('*', captured)));
      break; // longest prefix wins, as in TypeScript
    }
    for (const b of this.baseUrls) candidates.push(...candidatesFor(P.normalize(P.join(b, spec))));
    const resolved = candidates.find((c) => this.files.has(c)) || null;
    if (resolved) return { kind: aliasMatched ? 'alias' : 'baseUrl', resolved, candidates };

    const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    if (!aliasMatched && (this.deps.has(name) || this._isInstalled(name))) return { kind: 'package', resolved: null, candidates };
    return { kind: aliasMatched ? 'alias' : 'unknown', resolved: null, candidates };
  }
}

module.exports = { Resolver, candidatesFor, parseJsonc };
