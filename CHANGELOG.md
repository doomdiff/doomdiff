# Changelog

## 0.1.1 (2026-12-28)

- **Fixed: the plugin's session-start hook could cause network traffic.** In a partial
  clone (`git clone --filter=…`), git fetched missing file contents from that repository's
  own remote. The hooks now stop git from using the network at all.
- The README and `--help` now say that plain `doomdiff` can still make git do this in a
  partial clone.
- The plugin can be installed from GitHub:
  `/plugin install doomdiff --marketplace doomdiff/doomdiff`
- The plugin has an icon and an author, and declares that its hooks reach no network hosts.

If you installed the plugin from GitHub while it was still labelled 0.1.0, you already have
these changes.

## 0.1.0 (2026-12-27)

First release.

- `doomdiff text` checks the figures and citations in a document.
- `doomdiff` reports what changed in a git repository: files deleted but still imported,
  changes outside the task, and dependencies and config that changed on the side. It
  prints undo commands and never runs them.
- `doomdiff session` and the Claude Code plugin show what each prompt changed.
