# Customer offline checks

Run from the app root with Node 22 or later and npm.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run validate
NEX_SOURCE=/path/to/existing/nex npm run validate
```

The last command reads the pinned Git objects for Nex's actual manifest validator
and shared primitives. No checkout or installation of Nex is required. See [replay coverage](docs/validation/replay.md).
