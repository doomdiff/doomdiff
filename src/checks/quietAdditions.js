'use strict';
// Check 4: dependency changes (root package.json + package-lock.json) and
// changes to known-sensitive paths.

const fs = require('fs');
const path = require('path');
const { sensitiveCategory } = require('../sensitive');

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const NPM_LOCKS = ['package-lock.json', 'npm-shrinkwrap.json'];
const OTHER_LOCKS = /(^|\/)(yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

function lineDelta(c) {
  if (c.binary) return 'binary';
  if (c.added === undefined) return '';
  return `+${c.added} −${c.removed}`;
}

function diffMap(before = {}, after = {}) {
  const out = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(k in before)) out.push({ change: 'added', key: k, to: after[k] });
    else if (!(k in after)) out.push({ change: 'removed', key: k, from: before[k] });
    else if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out.push({ change: 'changed', key: k, from: before[k], to: after[k] });
  }
  return out;
}

function lockPackages(json) {
  const map = new Map();
  if (json && json.packages) {
    for (const [k, v] of Object.entries(json.packages)) {
      if (!k || !k.includes('node_modules/')) continue;
      map.set(k, { name: k.slice(k.lastIndexOf('node_modules/') + 13), version: v.version, top: k.startsWith('node_modules/') && k.indexOf('node_modules/', 1) === -1 });
    }
  } else if (json && json.dependencies) {
    const walk = (deps, prefix) => {
      for (const [name, v] of Object.entries(deps)) {
        const key = `${prefix}node_modules/${name}`;
        map.set(key, { name, version: v.version, top: prefix === '' });
        if (v.dependencies) walk(v.dependencies, `${key}/`);
      }
    };
    walk(json.dependencies, '');
  }
  return map;
}

function parse(text) {
  if (text == null) return { json: null };
  try { return { json: JSON.parse(text) }; } catch { return { error: true }; }
}

// atBase: Map(path -> text|null) of package.json / lockfiles at the merge-base,
// prefetched in parallel with the diff.
// readNow(path) -> text|null: the "after" side. Defaults to the working tree;
// session reports pass the content at a snapshot instead.
function quietAdditions({ root, changes, atBase, readNow: readAfter = null }) {
  const findings = [];
  const notChecked = [];
  const changed = new Map(changes.map((c) => [c.path, c]));

  // --- root package.json ------------------------------------------------
  const lockName = NPM_LOCKS.find((l) => changed.has(l));
  const readNow = readAfter || ((p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; } });

  let pkgBefore = null;
  let pkgAfter = null;
  if (changed.has('package.json')) {
    const b = parse(atBase.get('package.json'));
    const a = parse(readNow('package.json'));
    if (b.error || a.error) {
      notChecked.push(`package.json changed but could not be parsed (${b.error ? 'at base' : 'now'}), dependencies not compared`);
    } else {
      pkgBefore = b.json || {};
      pkgAfter = a.json || {};
      for (const field of DEP_FIELDS) {
        for (const d of diffMap(pkgBefore[field], pkgAfter[field])) {
          findings.push({ kind: `dependency ${d.change}`, file: 'package.json', field, name: d.key, from: d.from, to: d.to });
        }
      }
      for (const d of diffMap(pkgBefore.scripts, pkgAfter.scripts)) {
        findings.push({ kind: `script ${d.change}`, file: 'package.json', name: d.key, from: d.from, to: d.to });
      }
      const otherKeys = diffMap(
        Object.fromEntries(Object.entries(pkgBefore).filter(([k]) => !DEP_FIELDS.includes(k) && k !== 'scripts')),
        Object.fromEntries(Object.entries(pkgAfter).filter(([k]) => !DEP_FIELDS.includes(k) && k !== 'scripts'))
      ).map((d) => d.key);
      if (otherKeys.length) findings.push({ kind: 'package.json fields', file: 'package.json', fields: otherKeys });
    }
  }

  // --- npm lockfile -------------------------------------------------------
  if (lockName) {
    const b = parse(atBase.get(lockName));
    const a = parse(readNow(lockName));
    const c = changed.get(lockName);
    if (b.error || a.error) {
      notChecked.push(`${lockName} changed (${lineDelta(c)} lines) but could not be parsed`);
    } else {
      const before = lockPackages(b.json);
      const after = lockPackages(a.json);
      let added = 0, removed = 0, versions = 0;
      for (const k of after.keys()) if (!before.has(k)) added++;
      for (const k of before.keys()) if (!after.has(k)) removed++;
      const silent = [];
      let pkgNow = pkgAfter;
      if (!pkgNow) { const p = parse(readNow('package.json')); pkgNow = p.json || {}; }
      const direct = new Map();
      for (const f of DEP_FIELDS) for (const [n, spec] of Object.entries(pkgNow[f] || {})) direct.set(n, spec);
      const specChanged = new Set(findings.filter((f) => f.kind.startsWith('dependency')).map((f) => f.name));
      for (const [k, v] of after) {
        const old = before.get(k);
        if (!old || old.version === v.version) continue;
        versions++;
        if (v.top && direct.has(v.name) && !specChanged.has(v.name)) silent.push({ name: v.name, from: old.version, to: v.version });
      }
      if (added || removed || versions) {
        findings.push({ kind: 'lockfile', file: lockName, added, removed, versions });
      }
      for (const s of silent) {
        findings.push({ kind: 'lockfile version', file: lockName, name: s.name, from: s.from, to: s.to, note: 'not changed in package.json' });
      }
    }
  }

  // --- other lockfiles, nested package.json -----------------------------
  for (const c of changes) {
    if (OTHER_LOCKS.test(c.path)) notChecked.push(`${c.path} ${c.status} (${lineDelta(c)} lines), contents not parsed`);
    else if (c.path !== 'package.json' && /(^|\/)package\.json$/.test(c.path) && !c.path.includes('node_modules/')) {
      notChecked.push(`${c.path} ${c.status}, only the root package.json is compared`);
    }
  }

  // --- sensitive paths --------------------------------------------------
  for (const c of changes) {
    const cat = sensitiveCategory(c.path) || (c.oldPath && sensitiveCategory(c.oldPath));
    if (!cat) continue;
    findings.push({ kind: cat, file: c.path, oldPath: c.oldPath, status: c.status, added: c.added, removed: c.removed, binary: c.binary });
  }

  return { findings, notChecked };
}

module.exports = { quietAdditions, lockPackages, lineDelta, BASE_FILES: ['package.json', ...NPM_LOCKS] };
