'use strict';
// Regex-level import extraction. Not an AST. Known gaps (reported in the
// output, not hidden): computed import()/require() arguments, template
// literals with ${}, and import-like text inside string literals.

// One pass that matches comments and string literals together, so a "//" inside
// a string is not taken for a comment. Comments are blanked (newlines kept so
// line numbers stay right); strings are kept, since specifiers live in them.
const COMMENT_OR_STRING =
  /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`/g;

function stripComments(src) {
  return src.replace(COMMENT_OR_STRING, (m) => {
    if (m[0] === '/' && m[1] === '/') return '';
    if (m[0] === '/' && m[1] === '*') return m.replace(/[^\n]/g, '');
    return m;
  });
}

// import x from '...'; import '...'; import type {X} from '...'
const STATIC_IMPORT = /(?:^|[^\w$.])import\b\s*(?:type\b\s*)?(?:[\w$*{}\s,]*?\bfrom\s*)?(['"])([^'"\n]+?)\1/g;
// export * from '...'; export { a } from '...'; export type { A } from '...'
const RE_EXPORT = /(?:^|[^\w$.])export\b\s*(?:type\b\s*)?(?:\*\s*(?:as\s+[\w$]+\s*)?|\{[^}]*\}\s*)from\s*(['"])([^'"\n]+?)\1/g;
// require( / import(  -- argument checked separately
const CALL = /(?:^|[^\w$.])(import|require)\s*\(/g;
const LITERAL_ARG = /\s*(['"`])([^'"`\n$]+?)\1\s*[,)]/y;

/**
 * @returns {{ imports: {spec:string, line:number, via:string}[], dynamic: {line:number, via:string}[] }}
 */
function extractImports(source) {
  const code = stripComments(source);
  const imports = [];
  const dynamic = [];
  let lineStarts = null;
  const lineOf = (idx) => {
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) lineStarts.push(i + 1);
    }
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  for (const re of [STATIC_IMPORT, RE_EXPORT]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code))) {
      imports.push({ spec: m[2], line: lineOf(m.index + m[0].length - m[2].length - 1), via: re === RE_EXPORT ? 'export' : 'import' });
    }
  }
  CALL.lastIndex = 0;
  let m;
  while ((m = CALL.exec(code))) {
    const via = m[1] === 'import' ? 'import()' : 'require';
    LITERAL_ARG.lastIndex = CALL.lastIndex;
    const lit = LITERAL_ARG.exec(code);
    if (lit) imports.push({ spec: lit[2], line: lineOf(CALL.lastIndex), via });
    else dynamic.push({ line: lineOf(CALL.lastIndex), via });
  }
  return { imports, dynamic };
}

module.exports = { extractImports, stripComments };
