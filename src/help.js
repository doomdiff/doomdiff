'use strict';

const HELP = `doomdiff: checks the figures and citations in AI-written text, and reports what an AI
coding session actually changed.

usage
  doomdiff text <file> [--offline] [--json] [--verbose]
  doomdiff [--since <ref>] [--task "what you asked for"] [--json] [--verbose] [--timing]
  doomdiff session [--list] [--session <id>] [--data <dir>] [--json] [--verbose]

doomdiff text
  Checks the figures and citations in a markdown or plain text document. Reads
  piped text when no file is given. Sections: WRONG, with the failure pattern
  of each finding; LOOKUP FAILED, no usable answer came back; NOT FOUND, the
  service answered but its search did not turn it up; NOT CHECKED, printed on every
  run; CLEAN, a count.
  Exit codes as below.
  --offline       look nothing up; every citation goes to NOT CHECKED
  --verbose, -v   list everything that is otherwise only counted
  --json          machine-readable report
  The document never leaves your machine. The citations in it are looked up at
  doi.org, Crossref, arXiv, PubMed and the linked sites.

doomdiff
  Reports what an AI coding session actually changed, from git and the file system.
  Run it inside a git repository. It compares the merge-base of <ref> and HEAD
  with the working tree, including staged, unstaged and untracked files.

  --since <ref>   base to compare against (default: main). The merge-base with
                  HEAD is used, so commits on <ref> after you branched are ignored.
  --task <text>   what you asked for. Files it names are the scope; enables the
                  "outside scope" and "undo" sections. Without it they are skipped.
  --json          machine-readable report on stdout. Always printed, even when
                  clean; see "status".
  --verbose, -v   list every changed file instead of a one-line summary.
  --timing        print a timing breakdown to stderr.
  --help, -h      this text.
  --version       print the version.

what it reports, in this order
  still imported  files deleted or renamed that something still imports
  groups          when no task resolves to files: changed files grouped by the
                  commit they first appeared in, and any group that imports
                  nothing from (and is imported by nothing in) the other
                  groups. A reading aid, never scope, never undo.
  outside scope   changed files not named in --task, not one import away from
                  a named file (either direction, now or at the merge-base),
                  and not a named file's test
  added/changed   dependency, script and lockfile changes; changes to env
                  files, tsconfig, CI, migrations, build/deploy/lint config,
                  .npmrc, .gitignore, and agent config (CLAUDE.md, .claude/)
  undo            commands that revert only the out-of-scope files. Printed,
                  never run. A git stash comes first, so uncommitted edits can
                  be brought back. The git clean that deletes new files is
                  shown separately under its own warning.
  not checked     what this run could not see. Listed every time it applies.

  If nothing is found and nothing was skipped, it prints nothing and exits 0.

exit codes
  0  nothing found (silent, or only "not checked" lines)
  1  findings
  2  error of any kind, in one line on stderr. DOOMDIFF_DEBUG=1 adds a stack trace.

doomdiff session
  With the Claude Code plugin installed, a snapshot of the working tree is
  taken when each prompt ends. This prints what each prompt of the latest
  session in this repository changed, with dangling imports and quiet
  additions per prompt. Each prompt's changes run from the end of the previous
  prompt, so they include anything changed in between (hand edits, background
  agents). If nothing was recorded it says so and exits 2.
  --list          sessions recorded for this repository
  --session <id>  a specific session (id prefix)
  --data <dir>    the plugin's data folder, if not found automatically

what it is and is not
  - Facts only. No model calls.
  - \`doomdiff text\` looks up citations unless you pass --offline. Your document
    is never sent anywhere — only the citations in it are looked up. The code
    checks make no network requests, except that in a partial clone git may
    fetch missing file contents from the repository's own remote. The plugin's
    hooks never use the network.
  - Never writes to the repository it inspects: it works on a scratch copy of
    the index and a scratch object directory, with optional git locks off.
  - JavaScript and TypeScript projects in git. Not Python, Go or others.
  - No monorepo support: only the root package.json and root tsconfig/jsconfig
    path aliases are read.
  - Imports are found by a regex-level pass over import, export and require
    statements in .ts .tsx .js .jsx .mjs .cjs (.mts .cts) files, not a full
    parse. It misses dynamic imports with computed paths (import(\`./\${x}\`),
    require(name)) and template-literal paths, and imports inside .vue,
    .svelte, .astro and .mdx files. When a file was deleted or renamed, or an
    undo is printed, the run counts the files it cannot parse, except docs,
    data, HTML, styles, images, fonts, archives and files with no extension.
  - A gitignored .env has no baseline in git, so changes to it cannot be seen.
  - yarn.lock, pnpm-lock.yaml and bun lockfiles are reported as changed, not
    parsed. package-lock.json is parsed.
  - Needs git 2.31+ and Node 20+ (tested on Node 24).
`;

module.exports = { HELP };
