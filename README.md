# doomdiff

Checks the figures and citations in AI-written text, and reports what an AI coding
session actually changed.

`doomdiff text report.md` recomputes the sums, averages and percentages in a document,
and looks up its citations to see whether they exist and match. It says what is wrong,
what it could not check, and why. There are no model calls in it, now or later, and your
document never leaves your machine: only the citations in it are looked up.

```
doomdiff text   teacher-burnout.md  2 wrong · 0 not checked · 7 checked out

WRONG           arithmetic drift  line 47
                  Total: 50, 49, 49, mean 48
                  stated    48
                  correct   about 49.3
                  why       the mean of the 3 rows of "Total"
                fabricated citation  line 84
                  Osei, K. A. (2019). Secondary employment and occupational stress among basic school teachers in Ghana. *African Journal of Teacher Education*, 8(1), 44–61.
                  stated    pages 44–61 of African Journal of Teacher Education, volume 8
                  correct   "Preparing Namibian Student Teachers …", Niipare, pages 25–52; "Prevalence of …", Kuyokwa and others, pages 53–68
                  why       those pages belong to other articles, and Crossref's search did not find this title and author

NOT CHECKED     16 figures with no calculation stated, so nothing to recompute  (--verbose to list)
                whether the text is true, or its sources say what it claims: never checked

CLEAN           7 checked out: 3 calculations, 4 citations and links
```

[More on checking a document](#checking-a-document-doomdiff-text).

## What an AI coding session changed

Run in a git repository, plain `doomdiff` reports what a session actually changed, next to
what you asked for. It reads git and the file system and prints facts: files that were
deleted but are still imported, changed files the task never mentioned, dependencies and
config that changed on the side, and the exact git commands that put the out-of-scope
files back. It never writes to the repository it inspects, and it never runs the undo
commands it prints.

```
doomdiff        3 imports dangling · 6 of 8 files outside scope · 6 quiet additions

still imported  src/lib/old.ts  deleted  [dangling reference]
                  ← src/app.ts:1  './lib/old'
                  ← src/pages/home.tsx:3  '@/lib/old.js'
                src/util/index.ts  renamed → src/helpers/index.ts  [dangling reference]
                  ← src/c.ts:1  './util'

outside scope   task: 'app.ts' → src/app.ts
                in scope: 2 changed files (2 by import)
                .github/workflows/ci.yml  modified  +1 −0  [scope creep]
                package-lock.json         modified  +4 −1  [scope creep]
                package.json              modified  +4 −2  [scope creep]
                src/d.ts                  modified  +1 −1  [scope creep]
                src/helpers/index.ts      renamed from src/util/index.ts  +0 −0  [scope creep]
                src/new.ts                added  +2 −0  [scope creep]

added/changed   dependency added    zod ^3.23.8  (dependencies)  [silent dependency]
                script changed      build: "vite build" → "vite build --mode staging"  [quiet config change]
                script added        deploy: "vercel --prod"  [quiet config change]
                lockfile            package-lock.json  packages: 1 added, 1 version changed  [silent dependency]
                lockfile version    react 18.2.0 → 18.3.1  (not changed in package.json)  [silent dependency]
                CI workflow         .github/workflows/ci.yml  modified  +1 −0  [quiet config change]

undo            git stash push -m "doomdiff undo 2026-12-24 16:12:47" -- .github/workflows/ci.yml package-lock.json package.json src/d.ts
                git restore --source=2e1377ebdcd9 --staged --worktree -- .github/workflows/ci.yml package-lock.json package.json src/d.ts src/util/index.ts
                git rm --cached -q -- src/helpers/index.ts
                the stash holds the previous contents; if it fails, stop there. To get them back: git restore --source='stash@{1}' -- .github/workflows/ci.yml package-lock.json package.json src/d.ts  (stash@{0} if you did not run the new-files stash below)

undo new files  deletes 2 files this session added. Run the stash first, and stop if it fails: git clean on its own cannot be undone.
                git stash push -u -m "doomdiff undo new files 2026-12-24 16:12:47" -- src/helpers/index.ts src/new.ts
                git clean -f -- src/helpers/index.ts src/new.ts
                to get them back: git restore --source='stash@{0}^3' -- src/helpers/index.ts src/new.ts

changes         8 files  +12 −6   (--verbose to list)

not checked     1 dynamic import could not be resolved (computed import()/require()), e.g. src/loader.ts:1
                the undo keeps imports working but does not check types: run the type checker and the tests after it
                .env is gitignored, no baseline to compare
```

That is the test repository in `test/fixture.js`, run with
`doomdiff --task "fix the crash in app.ts"`.

## Install

It makes no model calls and never writes to the repository it inspects.
It prints nothing when a change is clean. (`doomdiff text` is different: it always
prints a report, because it can never check everything in a document.)

It needs Node 20 or later and git 2.31 or later. It has only been tested on Node 24.
It has no dependencies and no build step.
[CHANGELOG.md](CHANGELOG.md) says what changed in each version.

**In a project.** Add it as a dev dependency, so everyone on the project and CI
run the same version:

```
npm i -D doomdiff
npx doomdiff --since main
```

**Without installing.** npx downloads it on first use:

```
npx doomdiff --since main
```

**As a Claude Code plugin.** The plugin checks the figures in each answer and records
what each prompt changed (see below). In Claude Code 2.1.275 or later:

```
/plugin install doomdiff --marketplace doomdiff/doomdiff
```

That stays installed. The plugin does not add a `doomdiff` command to your terminal, so
use `npx doomdiff session` for its report.

The npm package contains the same plugin. To try it for one session only, start Claude
Code with it loaded after `npm i -D doomdiff`:

```
claude --plugin-dir ./node_modules/doomdiff
```

After the session, run `npx doomdiff session` in the same repository.

## Running it

```
doomdiff [--since <ref>] [--task "what you asked for"] [--json] [--verbose] [--timing]
```

| option | meaning |
|---|---|
| `--since <ref>` | Base to compare against. Default `main`. The merge-base of `<ref>` and `HEAD` is used, so commits that landed on `main` after you branched are not counted as changes. |
| `--task <text>` | What you asked for. Turns on the outside-scope and undo sections. Without it they are skipped, not guessed. |
| `--json` | Machine-readable report. Always printed, even when clean. |
| `--verbose`, `-v` | List every changed file instead of the one-line summary. |
| `--timing` | Timing breakdown on stderr. |
| `--help`, `--version` | |

The comparison is the merge-base against the working tree: commits on your branch,
staged and unstaged edits, and untracked files that are not gitignored.

## Checking a document: `doomdiff text`

AI-written reports go wrong in their own ways: sums that don't add up, and sources
that don't exist. `doomdiff text` checks the figures and citations in a markdown or
plain text document.

```
doomdiff text report.md
doomdiff text report.md --offline
```

The example at the top of this page is a real report it printed.

**The document never leaves your machine. The citations in it are looked up** at
doi.org, Crossref, arXiv, PubMed and the sites it links to, so those services see the
titles, identifiers and addresses it cites. `--offline` looks nothing up.

| option | meaning |
|---|---|
| `--offline` | No network. Every citation goes to NOT CHECKED. |
| `--verbose`, `-v` | List what is otherwise only counted. |
| `--json` | Machine-readable report. |

- **WRONG** holds verified findings only. The failure patterns are: arithmetic drift,
  percentage base error, total mismatch, unit mismatch, invalid ISBN, fabricated
  citation, mismatched citation and dead link.
- **LOOKUP FAILED** means no usable answer came back: a timeout, no network, or a wifi
  login page answering instead. It says nothing about the source, and a rerun may
  resolve it.
- **NOT FOUND** means the service answered, but its search did not turn the source up. It
  misses real papers too, so this is not proof that the source is invented.
- **NOT CHECKED** is printed on every run, clean or not, with a reason for each item.
  When doomdiff declines a claim but had a candidate, it shows it: `closest reading: 3 +
  4 + 5 = 12`. That is not a verdict; you decide.
- **CLEAN** is a count.

A citation that nearly matches a real paper shows that paper and what differs:
`differs: title ("psychology", not "psychiatry"); year (2011, not 2016)`. If nothing found
is by the same author or has the same title, no paper is shown. This is evidence for you
to judge, never an accusation.

"Fabricated" needs proof: an identifier its own registry doesn't have, or cited pages
that belong to other articles. A paper that just can't be found is "unverifiable",
because many real books, theses and conference papers are not in Crossref.

Exit codes are the same: 0 nothing wrong found, 1 findings, 2 error. A lookup takes up
to 6 seconds and a title search up to 12; three real reports took 4 to 29 seconds.

Piped text works too. **In Windows PowerShell 5.1, give a file name instead**: its pipe
turns every dash and accent into `?` unless `$OutputEncoding` is set to UTF-8.

## What each section means

**still imported.** A file was deleted or renamed, and something in the repo still
imports it by its old path. Each importer is listed with the line and the exact
specifier. An import that still resolves is not reported. For example, deleting
`foo.ts` while `foo/index.ts` exists is fine, and so is an importer the session
already updated.

**groups** (when no task resolves to files). Real task descriptions rarely name
files, and doomdiff will not guess scope from words. Instead it groups the changed
files by the commit each one first appeared in on the branch, largest first:

```
groups          12 groups of changes on this branch, by the commit each file first appeared in
                "Restyle every page with the new theme"  30 files  1a2b3c4
                "Add a usage report to the orders API"    4 files  5d6e7f8
                  connects to nothing else in the branch
                "Restyle the signup screens"              3 files  9a0b1c2
                + 9 smaller groups (18 files)
```

A group whose files share no direct import, in either direction, with any other
group's files is marked "connects to nothing else in the branch". Such a group is
always shown, even when it is small. Only groups with JS/TS files get the mark.
Files that are not committed yet, or that changed only in merge commits, get a
group of their own.

- **Not scope:** groups are a reading aid. They are never called in or out of
  scope, and they never produce undo commands.
- **Not findings:** they don't change the exit code. They appear only when the
  report already has something to say.
- **One commit:** if the branch is a single commit, the report says so and does
  not print one group.
- **What weakens them, when it applies, goes under "not checked":**
  - commits that mix unrelated changes
  - squashed history
  - commits rewritten after they were written (rebased or amended)
  - merge commits

**outside scope** (needs `--task`). The files the task names are the scope. In scope
means a named file, a file with a direct import to or from a named file, or a named
file's test (`x.test.ts`, `x.spec.ts`, `__tests__/x.ts`). Import edges are read as
the files are now and as they were at the merge-base, so an import the session
deleted still counts as a link. Task words are matched conservatively:

- **Counted:** a repo path, a unique path ending (`auth/login.ts`), a directory
  containing `/`, or an identifier that is exactly one file's name (`LoginForm` →
  `LoginForm.tsx`).
- **Ignored:** common English words such as fix, update, index and test.
- **Not used, and listed under not checked:** tokens that match several files, or
  that look like paths but match nothing.
- **Shown:** the first line of the section lists the files the task resolved to.
- **If the task names nothing doomdiff can find,** the section is skipped and the
  run says so.

**added/changed.** Dependency, script and other field changes in the root
`package.json`, and the `package-lock.json` package count, including versions that
moved in the lockfile without a `package.json` change. It also lists changes to
sensitive paths:

- env files and tsconfig
- CI workflows and migrations
- build, deploy and lint config
- `.npmrc` and `.yarnrc`
- `.gitignore` and `.husky`
- agent config: `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.cursor/`

**undo** (needs `--task`). Commands that revert only the out-of-scope files. They
are printed, never run. Run them in the order they are printed, and stop if a stash
fails, because the command after it could then lose what the stash did not save:

- **`undo`:** first a `git stash push` of the files, so uncommitted edits are saved.
  Then `git restore --source=<merge-base>` for files that existed there, and
  `git rm --cached` for new files git tracks. `git restore` on its own would
  overwrite uncommitted edits for good.
- **`undo new files`:** `git stash push -u` to save the new files, then `git clean -f`
  to delete them, under its own warning. Without the stash, `git clean` deletes them
  for good. New files that are committed on your branch are not in this stash, because
  git already has a copy.
- **To get the contents back,** each part prints a `git restore --source='stash@{…}'`
  line. It is not `git stash pop`, which can leave conflict markers in a file that also
  has commits on your branch.
- **When a stash cannot save a file,** the file is left out of the undo, and "not
  checked" says why. If new files cannot be stashed, the warning says that deleting
  them cannot be undone.

Paths that look like globs (Next.js `app/[id]/page.tsx`) switch the commands to
`git --literal-pathspecs`, so they cannot also hit `app/i/page.tsx`.

**kept.** An out-of-scope file that an in-scope file imports is never put in an undo
command, because reverting or deleting it would leave that import dangling. The
same goes for anything a kept file imports, and for a file whose name matches an
in-scope import doomdiff could not resolve. Each kept file is listed with the
importer and the reason, and it is still listed under outside scope:

```
kept            src/lib/format-steps.ts
                  kept out of undo: imported by src/app/orders/[id]/page.tsx, in scope
```

**The label** in brackets at the end of each finding names its failure pattern:

| label | printed under |
|---|---|
| `[dangling reference]` | still imported |
| `[scope creep]` | outside scope: not in what `--task` asked for |
| `[silent dependency]` | added/changed: dependencies and lockfiles |
| `[quiet config change]` | added/changed: scripts, CI, env, build and agent config |

**The headline** is at most three counts, in fixed order: dangling imports, files
outside scope, quiet additions (each row of added/changed counts as one). When there
are no findings it shows how many things were not checked.

**changes.** A one-line count of changed files and lines, shown only when
something else is being reported. `--verbose` lists them.

**not checked.** What this particular run could not see, for example a gitignored
`.env` or a computed `import()`. It appears whenever it applies, and only then.

## Quiet by default

This is about the code checks. `doomdiff text` always prints a report.

If nothing is outside scope, nothing dangles, nothing was added quietly and nothing
was skipped, doomdiff prints nothing and exits 0. Silence means it found nothing and
knows of nothing it could not check in this change. If there are no findings but something could not
be checked, it prints the headline, the changes line and the not-checked lines
(sometimes commit groups too), and still exits 0.

Files doomdiff cannot parse, such as Python or a shell script, are mentioned only when
a file was deleted or renamed, or when undo commands are printed. Those are the only
times such a file could be hiding a dangling import, so an ordinary edit stays silent.

| exit | meaning |
|---|---|
| 0 | nothing found (silent, or only "not checked") |
| 1 | findings |
| 2 | error of any kind: not a git repository, unknown ref, bad arguments, or doomdiff itself failing |

`--json` prints a report object every time. Its `status` is `clean`,
`not-fully-checked` or `findings`, and the undo commands are included as argv
arrays with `neverRun: true`.

## What it promises

- **No model calls.** The code checks read only `git` and `fs`.
- **Network.** `doomdiff text` looks up citations unless you pass --offline. Your
  document is never sent anywhere — only the citations in it are looked up. The code
  checks make no network requests themselves, with one exception that comes from git: in a
  partial clone (`git clone --filter=…`), plain `doomdiff` can make git fetch file
  contents the clone left out, from that repository's own remote. The plugin's hooks
  never use the network, in any clone: they switch that off.
- **It never writes to the inspected repository.**
  - `GIT_OPTIONAL_LOCKS=0` is set for every git call.
  - Untracked files are added as intent-to-add to a scratch copy of the index in the
    temp directory. That is how git can see them and pair them with deletions as
    renames.
  - Git writes the empty blob object even for intent-to-add. That write goes to a
    scratch object directory, and the real one is linked only for reading.
  - A test compares every file under `.git`, with sizes and mtimes, before and after
    a run.
- **It never runs the undo commands.** A test checks that the repo is untouched
  after a run with `--task`. Other tests run the printed commands on throwaway
  repos and check that exactly the in-scope changes remain.

## Speed

Measured with `test/bench.js`:

- **Repo:** a generated git repository of 3000 TypeScript files with four imports
  each, half of them through a `@/*` tsconfig alias.
- **Simulated session:** 5 files deleted, 5 renamed, 20 edited, 10 new untracked
  files, one dependency added.
- **Method:** each figure is the median of a batch of 11 runs, each run a fresh
  `node bin.js` process, timed from outside.

| | median wall clock per batch |
|---|---|
| without `--task` | 694 ms, 894 ms (two batches) |
| with `--task` | 1002 ms, 1160 ms (two batches) |

**On a real branch.** The same machine ran a private Next.js app, 211 files, on a
17-commit branch with 55 changed files, compared with `origin/main`. The three
cases were interleaved run by run, with 21 runs of each per batch:

| | median per batch | fastest–slowest run |
|---|---|---|
| no `--task` (nothing to report) | 676 ms, 730 ms | 547–931 ms |
| `--task` naming files: scope, no groups | 817 ms, 870 ms | 635–1121 ms |
| `--task` naming no files: commit groups | 979 ms, 1033 ms | 792–1304 ms |

Grouping costs about 300 ms on its own (median of the `--timing` stage). It runs
three more git commands: the branch log, the committed diff and a count of merges.
So with groups on, a run takes about one second, and single runs went up to 1.3 s.

**Machine:** Intel Core i5-1035G4 (4 cores, 8 threads) and 16 GB RAM, on an NVMe SSD.
It ran Windows 11 Pro 23H2 (10.0.22631) with Microsoft Defender real-time protection
on, Node 24.15.0 and git 2.54.0.windows.1.

**Where the time goes:**

- **Starting processes:** on this machine `git --version` alone takes about 130 ms,
  and doomdiff starts git in two dependent stages (refs and file list, then the
  diff).
- **Reading files:** reads cost 1 to 2 ms each with on-access scanning. Instead of
  reading the whole repo, one `git grep` picks the 70 files that could import a
  removed file, and only those are parsed. A full scan of all 3000 files gives the
  same 70 importers.
- **Scope check:** `--task` adds one more git call, which reads the changed files at
  the merge-base.
- **Commit groups:** three more git calls when no task resolves (see above).

Expect it to be faster on Linux, on macOS, or without on-access antivirus. Run
`--timing` to see the breakdown on your machine.

## Limits

These are what doomdiff does not see. When one applies to a run, the report says
so, except where a limit below says it doesn't.

- **JavaScript and TypeScript only, in git.** Imports are only looked for in
  `.ts .tsx .js .jsx .mjs .cjs .mts .cts` files. When a file was deleted or renamed, or
  undo commands are printed, the run counts every file it cannot parse, in any language,
  with the three commonest extensions and one example.
- **Some files that can import others are not in that count.** It leaves out docs, data,
  HTML, styles, images, fonts, archives and files with no extension. Most of those import
  nothing, but HTML and stylesheets can, and doomdiff does not check them.
- **Imports are found by pattern, not by parsing.** It reads `import`, `export … from`
  and `require` statements, after stripping comments, with regular expressions. This is
  true of every run, so the report does not repeat it.
- **Dynamic imports with computed paths are not followed.** For example
  `` import(`./pages/${name}`) ``, `require(name)` and other template-literal paths.
  When a file was removed, the run counts them and points at one.
- **A gitignored `.env` cannot be checked.** Git has no earlier version to compare
  against. Tracked env files such as `.env.example` are checked.
- **yarn.lock, pnpm-lock.yaml and bun lockfiles are not parsed.** A change to one is
  reported with its line counts. `package-lock.json` is parsed.
- **An edit git cannot see is not reported.** git calls a file unchanged when its size and
  modified time are unchanged. If an edit keeps the size and something then puts the old
  modified time back (`cp -p`, `rsync -t`), `git status` and `git diff` can miss it, and so
  can doomdiff. The report cannot tell when this happens.
- **Files git was told to ignore changes to are not checked.** That is any file marked
  `assume-unchanged` or `skip-worktree`. The run counts them and names one.
- **No monorepos.** Only the root `package.json` and the root tsconfig/jsconfig path
  aliases are read. A nested `package.json` change, or nested aliases when they
  matter, are reported as not checked.
- **The undo checks imports, not types.** A file restored to its merge-base version
  may call something an in-scope file has since changed. doomdiff does not run the
  type checker or the tests. Run them after an undo. Every report with an undo says so.
- **`doomdiff text` reads patterns, not meaning.** It does not read sums with
  brackets, powers or fractions, numbers written as words, or anything inside code. It
  says so when it meets one, except for numbers in words. A total or mean stated in words ("3
  calls, 4 and 2, for a total of 10", "the mean of 12, 18 and 24 is 20") is called wrong
  only when the figures are a plain list and nothing else could explain it, such as a
  product, a weighted average or a figure from an earlier sentence. The evidence for that
  check is uneven: across 40,000 real paragraphs it accused no correct one, but it found
  only a handful of such sentences and could judge two, so check the sum yourself when
  it calls one wrong. Forms that never turned up in a real document, such as "12, 18 and
  24 ms, a mean of 20", are never called wrong: the report shows the closest reading. A name and a year alone are
  never treated as a citation.
- **Aliases from bundler config are not read.** That means aliases set only in Vite,
  webpack or Babel. An import through one that ends in a removed file's name is
  reported as not checked.

## The Claude Code plugin: what each prompt changed

The repository is also a Claude Code plugin (`.claude-plugin/`, `hooks/`). With
it installed, doomdiff records a snapshot of the working tree when each prompt
ends, and `doomdiff session` shows what each prompt of the latest session
changed:

```
doomdiff        5 prompts · 1 import dangling (prompt 3) · 1 quiet addition (prompt 3) · 1 prompt ended, unknown how

session         aaaa1111  19:28–19:28  app
                each prompt's changes run from the end of the previous prompt, so they include
                anything changed in between: hand edits, background agents

prompt 3        19:28  "fix the flicker when the plan loads"
                since prompt 2 ended (19:28)
                still imported  src/lib/parse.ts  deleted here, imported now  [dangling reference]
                                  ← src/app/page.tsx:1  '../lib/parse'
                added/changed   dependency added    swr ^2.2.5  (dependencies)  [silent dependency]
                background      a background agent was still running when this prompt ended:
                                  a91c04e7 "Update plan loading tests" (Explore)
                                  these changes may include its work
                3 files  +3 −2
                package.json         modified   +2 −1
                src/lib/parse.ts     deleted    +0 −1
                src/lib/use-plan.ts  added      +1 −0
```

**When a prompt ends.** If the prompt that just ended left a dangling import or
a quiet addition, or Claude's answer has a wrong calculation, one line appears under
the answer. Claude Code prefixes it:

```
Stop says: doomdiff: 2 imports dangling · 1 quiet addition
```

For code it is the headline only: counts and nouns, one line. A clean prompt shows
nothing, apart from two things it mentions once per session: citations (below), and
files doomdiff cannot parse, at the first prompt that changes files:

```
Stop says: doomdiff: 12 files in this repository that doomdiff cannot parse (.py), imports not checked
```

When a background agent was running, the line names it
(`· 1 background agent running (a91c04e7)`), because those changes may be its
work. The full breakdown is in `doomdiff session`.

**It also reads Claude's answer.** A wrong calculation is always reported, and the line
quotes the first one:

```
Stop says: doomdiff: 1 arithmetic drift: 128 + 94 = 232, should be 222 · 3 citations not looked up
```

Citations on their own are mentioned once per session, at the first answer that has
any. After that they are only mentioned beside something wrong:

```
Stop says: doomdiff: 3 citations in that answer, not looked up. Run `doomdiff text <file>` to check them.
```

This check is offline: the hook never uses the network. The answer is never stored,
and neither is any of its wording. So that `doomdiff session` can show a wrong figure
later, the log keeps its numbers: the operands, the stated figure and the correct one.
To look the citations up, save the text and run `doomdiff text` on it.

In the session report they appear under their prompt and in the headline:

```
doomdiff        4 prompts · 3 imports dangling (prompt 4) · 1 wrong figure (prompt 3) · 2 citations not looked up (prompt 3)
```

The headline shows at most three, in this order: dangling imports, wrong figures, quiet
additions, citations, prompts with no end. If there are more, it says how many. A wrong
figure is a finding, so the exit code is 1. Citations on their own are not.

**The session report.** Run it in the repository the session worked in:

```
doomdiff session [--list] [--session <id>] [--data <dir>] [--json] [--verbose]
```

| option | meaning |
|---|---|
| `--list` | List the sessions recorded for this repository. |
| `--session <id>` | Show one session, by the start of its id. Default: the latest. |
| `--data <dir>` | The plugin's data folder, if it isn't found automatically. |
| `--json` | Machine-readable report. |
| `--verbose`, `-v` | List every changed file. |

It exits 0 if nothing was found, 1 with findings, and 2 if nothing was recorded.

To use the plugin, see [Install](#install).

**What a prompt's changes mean.** Snapshots are taken when a prompt ends, not
when it starts, so a prompt's changes run from the end of the previous prompt to
the end of this one. Anything that changed in between is included: your own
edits, a background agent still working. The report says this at the top and
names any background agent Claude Code reported as running. It never assigns
that work silently.

**Prompts are shown as their text.** Subagent hand-backs and loop ticks reach the
hook as prompts too. doomdiff shows the text (`"<agent-message from=…>"`,
`"say tick"`) and lets you judge; it does not guess who typed what.

**A prompt with no end.** If a prompt is interrupted, fails, or Claude Code closes,
no Stop event arrives and no snapshot is taken. The prompt is shown as "ended,
unknown how". Its changes cannot be separated from the next prompt's, so both
prompts are shown over one change list, and the report says why.

**What it costs.** Nothing before a prompt: the prompt and session-start hooks
run in the background, and the prompt hook only records the prompt's id and
text. The snapshot and the one-line check run when Claude has finished
answering, and a prompt you send in that moment waits for them. Measured on
the machine in Speed above, on the same private Next.js app (211 files), median
of 11:

| when a prompt ends | median per batch | fastest–slowest |
|---|---|---|
| no files changed (questions, explanations) | 689 ms, 714 ms | 603–1066 ms |
| files edited, nothing found | 831 ms, 931 ms | 683–1554 ms |
| an imported file deleted (the line is shown) | 1087 ms | 924–1574 ms |

The fixed part is about 340–390 ms to start the hook at all: git, git's shell
and node (see below for why it starts through git). Knowing whether anything
changed takes the snapshot itself, about 310 ms here (two git calls). When the
working tree is identical to the previous snapshot the hook stops there and runs
no checks; that is the first row. Each git call costs 45–90 ms here with
on-access antivirus scanning. The log records, per prompt, whether files changed
and what the hook cost, so real sessions will show how often the fast path
applies.

**Checking the answer happens on every prompt,** including the ones that change no files,
and runs while git is already working. This was measured separately, on a clone of this
repository, not the app in the table above, so don't add the two together exactly. Added
time on a prompt that changed no files, over 15 alternating pairs with the check on and
off: nothing measurable for an answer with no figures, 88 ms for a sum and two citations,
and 141 ms for a 4.7 KB report with citations.

**What it stores, and where.** Everything goes in the plugin's data folder
(`~/.claude/plugins/data/doomdiff…/sessions/<session id>/`), never in your
repository:

- one log line per event
- the first 500 characters of each prompt, with a note when it was cut (people
  paste keys and whole files into prompts)
- a scratch index and the blobs of changed files
- how many wrong figures and citations each answer had, and the numbers of up to five
  wrong figures (operands, stated, correct), but none of the answer's wording
- empty marker files recording what has already been mentioned in the session

**`doomdiff text` stores its lookups there too,** in `citations.json` in the latest
session's folder, if the plugin recorded a session in the last 24 hours. That puts the
titles, identifiers and web addresses your document cites on disk, with what the
registries answered, so nothing is fetched twice. The document itself is not stored.
With `--offline`, or with no recent session, nothing is stored.

Sessions not written to for 14 days are removed when a session starts.

**It never writes to your repository.** Snapshots stage into a scratch index and
object store with no link to the real objects, so git cannot "freshen" them, and
link them only for reading. The tests check that every file in `.git` keeps its size
and mtime across a whole recorded session.

**It needs node, and it fails quietly without it.** The hooks are node scripts,
but they are started through `git`, which doomdiff needs anyway. If node is
missing, the launcher prints nothing, exits 0, and leaves a marker. A hook that
calls a missing interpreter directly shows a red "hook failed" under every
prompt; this one shows nothing. `doomdiff session` then says "no snapshots were
taken: node was not available" and exits 2. It never shows an empty report that
looks clean.

## Planned, not promised

These three are planned additions to the Claude Code plugin described above. None is
built yet:

- **Every message counts toward scope, not just the first prompt.** Files you name
  later (an `@src/...` mention, a pasted stack trace, "no, the one in onboarding")
  would be matched with the same conservative rules.
- **Confirm a scope from the groups.** At the end of a session you would be shown
  the commit groups and asked which ones you meant. What you pick becomes the
  scope, so "outside scope" is a fact again. doomdiff would only suggest; your
  choice decides.
- **A precise mode.** A setting, `precise: true`, would also take a snapshot when each
  prompt starts, so a prompt's changes include nothing from the gap before it. It would
  add about 300 ms to every prompt, so it would be off by default.

## Development

```
npm test                       # node --test, no dependencies
npm run test:offline           # the same with the network cut off; fails if anything reaches out
node test/bench.js 3000 11     # timing on a generated repo
node test/fixture.js           # build the trap repo in a temp dir and print its path
DOOMDIFF_DEBUG=1               # set this to get the stack trace with an error
```

**Run doomdiff from a copy when you work on doomdiff.** Run on its own repository, it
loads the very files you are editing. Delete or break one and it can only say, for
example, `doomdiff: Cannot find module './src/errors'`, not report the import you left
dangling. The plugin has the same problem: its hook goes quiet, and the reason is only in
the session log. Clone the repository somewhere else, and use that clone's `bin.js` and
`--plugin-dir`.

## Contributing

Bug reports and pull requests are welcome, especially a case where doomdiff
reported something false, missed a dangling import, or wrote anything to a
repository it inspected. Include the commands to reproduce it on a throwaway
repository; `test/fixture.js` shows how the tests build one.

Three things will not be accepted, whatever they add:

- **Model calls.** doomdiff reports facts. No model calls, now or later. That is
  the product, not a limitation.
- **Network requests in the code checks.** They read git and the file system
  only. `doomdiff text` is the one command that looks anything up.
- **Runtime dependencies.** It installs nothing but itself, so anyone can read
  all of it. Test-only tooling counts too: the tests use `node:test`.

A change also has to keep the promises in "What it promises": it never writes
to the inspected repository (the tests check that every file in `.git` keeps its
size and mtime) and never runs the undo commands it prints. If a change makes a check
less certain, it should say so under "not checked" rather than guess.
