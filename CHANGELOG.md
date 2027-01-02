# Changelog

## 0.1.3 (2027-01-02)

What is shown beside a citation that nearly matches. None of this changes what is called
wrong.

- **Fixed: an unrelated paper could be shown as the closest one**, while the real paper by
  the same authors was left out. The closest is now chosen by title, authors and year
  together, and if nothing is related, nothing is shown.
- The report says what differs: `title ("psychology", not "psychiatry"); year (2011, not
  2016)`.
- Citations, closest papers and DOIs are no longer cut off.
- A lookup refused for too many requests (429) is tried once more before it is reported as
  failed.

## 0.1.2 (2026-12-30)

- **Fixed: a real paper could be called fabricated behind a wifi login page.** A page that
  answered in place of arXiv was read as "no such paper". An answer now counts only if it
  is the service's own.
- **Fixed: correct totals could be called wrong** when the figures were labels ("phases 1, 2
  and 3, for a total of 12 weeks") or the total counted something else ("24 rooms, with a
  total of 150 beds").
- `doomdiff text` and the plugin now check means stated in sentences ("the mean of 12, 18
  and 24 is 20"), and more ways of stating a total.
- When a claim is not judged, `doomdiff text` shows the closest reading of its figures.
  Forms too rare to have been tested on real documents ("12, 18 and 24 ms, a mean of 20")
  only get this, and are never called wrong.
- A lookup that failed and a source that was looked up but not found are now reported
  separately.
- For contributors: `npm run test:offline` runs the tests with the network cut off, and
  fails if anything tries to reach out.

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
