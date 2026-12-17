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
required method and service lists. No worker, live job, model, session or database is used.

To assemble the committed source for independent offline review, from the repository root run
`git archive --format=tar HEAD:packages/apps/moonsleep-claims/app > /tmp/moonsleep-claims-review.tar`.
This review archive carries tests, docs and the validation scripts. It is not a site release.
