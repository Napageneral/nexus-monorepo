# WWEX SpeedShip package validation

**Status:** VALIDATION

**Last Updated:** 2026-12-21

---

Use a disposable checkout with Node 22 (including TypeScript stripping) and
npm 10. Build the sibling TypeScript adapter SDK. Build the CLI from the
pinned Nex commit. Install the adapter dependencies with `npm ci --ignore-scripts`.
Run from `packages/adapters/wwex-speedship` with network access disabled.

```sh
npm test
npm run lint
npm run build
./dist/index.js adapter.info
node ../../../nex/dist/entry.js package validate .
```

- The manifest test checks the adapter ID, platform, command and skill path.
- Setup tests check the exact stored configuration and reject a password,
  an invalid confirmation and a local file path. Health must report every
  authority flag and credential receipt as false.
- The built command must report platform `speedship`, one custom setup method
  (`wwex_speedship_external_capture`) and no provider methods.
- Require every command to exit successfully and package validation to return
  no errors or warnings. Stop before installation or connection setup.
