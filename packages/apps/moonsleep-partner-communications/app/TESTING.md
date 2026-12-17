# Testing

From this package root with Node 24, run the methods, hooks and UI checks
without a Nex checkout.

```sh
npm ci --ignore-scripts
npx --no-install vitest run methods/*.test.ts hooks/*.test.ts ui/src/*.test.ts
```

### Historical shadow and migration proofs

Use a disposable umbrella tree with this package at its normal path. At the
umbrella root, extract `src`, `roles` and `package.json` from Nex
`cabe3d83ed00e4390f2dae654b48f3d70448077e` into an empty `nex/` directory.
This is the gitlink from the calibration change. Install the fixture dependencies
at the disposable root, then run the package commands.

```sh
npm install --ignore-scripts --no-package-lock --no-save ajv@8 ajv-formats@3 pg zod@4 json5 yaml @sinclair/typebox@0.34.48 croner
cd packages/apps/moonsleep-partner-communications/app
npm ci --ignore-scripts
npm test
npm run test:semantic-calibration
npm run test:canonical-prep
```

The Node tests include a historical schema assertion. Vitest runs the bounded
shadow specs, methods, hooks and UI. Nex `720391489c` has no SQLite migration
initializer, memory migration helpers, ledger `DatabaseSync` type or semantic
calibration modules. Its memory operations use PostgreSQL stores. These
historical tests cannot establish compatibility of the old shadow scripts with
that runtime. Do not use them to authorize a release.

The canonical preparation cleanroom copies only the Partner package contracts,
fixtures, scripts, TypeScript source and the historical schema helper into a private temporary directory.
It runs the complete Node contract suite, prepares the sanitized Surewal
cross-channel migration plan twice, requires byte-identical plans and receipts,
and verifies that provider write, identity merge, external-domain write, and
draft-or-send authority all remain false. It does not call Nex, a provider, a
database, or production.

Prepare one reviewable shadow migration plan directly:

```bash
node --experimental-strip-types scripts/prepare-canonical-migration.mjs \
  --manifest contracts/partner-canonical-profiles.v1.json \
  --fixture fixtures/canonical/surewal-cross-channel-golden.v1.json \
  --out /tmp/partner-canonical-plan.json
```

The command creates a source-only candidate plan. It does not register
profiles, create Nex elements, advance observation heads, publish projections,
or grant authority. Those operations remain blocked until the shared Wave 1
core contract is published and consumed.

The production-shaped Linux/AMD64 PostgreSQL proof is run through
`scripts/test-canonical-surewal-postgres-cleanroom.sh` after packaging the app
against an exact Nex release image. The canonical runner uses the governed app
installation API and keeps provider reads, adapter installation, live data,
promotion, and production outside the synthetic proof.

Build the immutable source-bound dormant production package after committing
and verifying a clean worktree:

```bash
npm run build:production-release
```

This emits the hash-bound archive, release manifest, and dormant-upgrade input
under ignored `dist/`. It performs no install or production action. Validate a
later runtime readback with:

```bash
npm run verify:production-postflight -- \
  --input /path/to/readback.json \
  --out /path/to/receipt.json
```

The focused suite also creates the exact 7,986-record production corpus shape
in memory, commits one 50-record proposal batch, and proves:

- the inbox returns stable bounded pages;
- 50 records are proposed and 7,936 remain visible as unreviewed;
- the final page contains exactly 36 records;
- replay creates no second proposal record;
- overlapping batches surface as proposal conflicts;
- missing coverage and attempted reviewed model output fail before ingest.
