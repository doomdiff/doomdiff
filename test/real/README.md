# Three AI-written reports

Held-out test material for `doomdiff text`. Claude wrote each report in one pass, with
no citation checking and no errors planted on purpose. When they were added, nobody
knew which references were real. They are kept exactly as written.

One reference is known to be fabricated: **Osei (2019)** in `teacher-burnout.md`. The
pages it cites, 44–61 of *African Journal of Teacher Education*, volume 8, belong to two
other articles. The other 12 references are real. The same report also has a wrong mean:
48 for 50, 49 and 49.

To reproduce it from the root of the repository (this looks the citations up, and takes
up to about half a minute):

```
node bin.js text test/real/teacher-burnout.md
```

If Crossref is slow, Osei may come back as "lookup timed out, rerun may resolve this".
Run it again.

The first run on these reports was a fair test. The page check, the average check and
the price check were added because of what that run missed, so they are not a fair test
of those. `test/recorded/` holds the responses, so `npm test` stays offline.
