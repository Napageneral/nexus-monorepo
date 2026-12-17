# Local contract checks

From this directory with Node 24+ and npm, supply a local Napageneral/nex Git repository
containing the commit pinned in [the spec](docs/specs/claims.md).

```sh
npm install --ignore-scripts --no-package-lock
npm test
npm run typecheck
npm run validate -- /path/to/nex
```

The first two checks after installation are self-contained. The last command reads pinned
Git objects without changing the checkout. It loads Nex's manifest validator, lifecycle
runner and original internal dispatcher in a temporary directory under local node_modules.
It compares each original route and packaged default export using synthetic inputs, a
fixed clock and recording fakes. It checks the full results, all attempted calls and the
runtime method and attempt service lists separately. No worker, live job, model, session or database is used.

The rehearsal chains the scanner, classifier, investigator backfill, investigator and health
check. It covers empty and partial inputs, full pages followed by both cursor resumes,
duplicates, lost acknowledgements, permanent failures, controlled skips, unrelated refusals,
an unreadable admission holder and unhealthy watermarks. It checks the same investigation
request from both producers and one acceptance by a recording fake. The fake survives a
handler retry in memory. Worker restart, durable storage and effective grants still require
the isolated and site checks in [the validation ladder](docs/validation/claims.md).

The validator inventories the pinned Claims files and rejects old local dispatch helpers.
That inventory includes tests with shared Mail coverage. Transfer those cases before any
future removal. Keep the pinned Git objects available for comparison after retirement.

To assemble the committed source for independent offline review, from the repository root run
`git archive --format=tar HEAD:packages/apps/moonsleep-claims/app > /tmp/moonsleep-claims-review.tar`.
This review archive carries tests, docs and the validation scripts. It is not a site release.
