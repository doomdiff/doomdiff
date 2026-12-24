'use strict';
// Turns the free text of --task into the files it names ("seeds").
// Deliberately conservative: a token counts only if it is
//   - a repo path (exact, or a unique path suffix such as 'auth/login.ts'),
//   - a directory path containing '/' (all files under it), or
//   - a bare identifier that is exactly the name of ONE file without its
//     extension ('LoginForm' -> src/ui/LoginForm.tsx).
// Ambiguous tokens are not used and are reported, so the scope is never a guess.

const path = require('path');

const P = path.posix;
// Words that name a file in many repos but in a task are almost always English.
const STOP = new Set([
  'index', 'main', 'test', 'tests', 'spec', 'fix', 'add', 'remove', 'update', 'delete', 'change', 'make',
  'use', 'new', 'old', 'file', 'files', 'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'readme',
]);
const KNOWN_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|md|mdx|css|scss|sass|less|html|vue|svelte|astro|ya?ml|toml|sql|prisma|sh|graphql|gql|svg|txt|lock|env)$/i;
const LEAD = /^[(\[{<"'`*]+/;
const TRAIL = /[)\]}>"'`*.,;:!?]+$/;

function stemOf(p) {
  return P.basename(p).replace(/\.[^.]+$/, '');
}

function tokensOf(task) {
  const out = [];
  for (const raw of task.split(/\s+/)) {
    if (!raw || /^[a-z]+:\/\//i.test(raw)) continue; // URLs
    const t = raw.replace(/\\/g, '/');
    const variants = [...new Set([t, t.replace(LEAD, '').replace(TRAIL, ''), t.replace(TRAIL, '')])]
      .map((v) => v.replace(/^\.\//, '').replace(/^\//, ''))
      .filter(Boolean);
    out.push({ raw: raw.replace(LEAD, '').replace(TRAIL, '') || raw, variants });
  }
  return out;
}

/**
 * @param {string} task
 * @param {Set<string>} pool  paths that exist now or were removed this session
 * @returns {{ seeds: Map<string,string>, ambiguous: {token:string,count:number}[], notFound: string[] }}
 *          seeds: path -> the task token that named it
 */
function resolveTask(task, pool) {
  const seeds = new Map();
  const ambiguous = [];
  const notFound = [];
  const all = [...pool];
  const byStem = new Map();
  for (const p of all) {
    const s = stemOf(p);
    if (!byStem.has(s)) byStem.set(s, []);
    byStem.get(s).push(p);
  }
  const add = (paths, token) => { for (const p of paths) if (!seeds.has(p)) seeds.set(p, token); };

  for (const { raw, variants } of tokensOf(task)) {
    let matched = false;
    let ambiguousCount = 0;
    for (const v of variants) {
      const pathLike = v.includes('/') || KNOWN_EXT.test(v);
      if (pathLike) {
        const dir = v.replace(/\/+$/, '');
        if (pool.has(dir)) { add([dir], raw); matched = true; break; }
        const under = all.filter((p) => p.startsWith(`${dir}/`));
        if (v.includes('/') && under.length) { add(under, raw); matched = true; break; }
        let suffix = all.filter((p) => p.endsWith(`/${dir}`));
        if (!suffix.length) {
          const lower = dir.toLowerCase();
          suffix = all.filter((p) => p.toLowerCase() === lower || p.toLowerCase().endsWith(`/${lower}`));
        }
        if (suffix.length === 1) { add(suffix, raw); matched = true; break; }
        if (suffix.length > 1) ambiguousCount = Math.max(ambiguousCount, suffix.length);
      } else if (/^[A-Za-z_$][\w$-]{2,}$/.test(v) && !STOP.has(v.toLowerCase())) {
        const hits = byStem.get(v) || [];
        if (hits.length === 1) { add(hits, raw); matched = true; break; }
        if (hits.length > 1) ambiguousCount = Math.max(ambiguousCount, hits.length);
      }
    }
    if (matched) continue;
    if (ambiguousCount) ambiguous.push({ token: raw, count: ambiguousCount });
    else if (variants.some((v) => KNOWN_EXT.test(v))) notFound.push(raw);
  }
  return { seeds, ambiguous, notFound };
}

module.exports = { resolveTask, tokensOf, stemOf };
