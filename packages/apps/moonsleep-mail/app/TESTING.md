# Offline validation

Use Node 22.12 or newer from this app directory. The first three commands
need only this package. For the differential check, pass a local Git repository
containing Napageneral/nex commit `9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96`.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run validate -- /path/to/nex
```

The last command uses Git object reads. It copies the runtime files into a
disposable directory, validates the manifest with Nex, loads the lifecycle
hooks and compares all four handlers against their pinned originals. All
records, model responses, clock readings and job admissions are fixtures.
No site, API token, database URL or provider access is needed.

In an umbrella CI checkout with its pinned Nex CLI built, also run
`node ../../../../nex/dist/entry.js package validate "$PWD"` to check the
required package files. See [validation](docs/validation/mail.md).
