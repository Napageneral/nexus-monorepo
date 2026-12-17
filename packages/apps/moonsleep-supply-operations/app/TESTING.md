# Supply offline checks

Run these commands from the app root with Node 24 and npm.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Use only the fixture runtime. See [replay coverage](docs/validation/replay.md).
