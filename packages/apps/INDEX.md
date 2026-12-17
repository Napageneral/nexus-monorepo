---
title: "Apps Workspace"
summary: "Discovery entrypoint for app authors working inside the Nex monorepo."
---

# Apps Workspace

This directory contains Nex app packages.

Use this file when you are working on an app package and need to know:

- where app-local docs should live
- which canonical platform docs govern app authoring
- what validation path an app must clear before it is production-ready

## What Belongs Here

Each real app package should live in its own package root under this directory.
That package root should also be the root of the app's standalone git repo,
mounted into the umbrella repo as a submodule.

Typical package shape:

```text
apps/<app-id>/
  app.nexus.json
  docs/
    specs/
    workplans/
    validation/
  scripts/
```

Package-local docs define the app itself.
Canonical cross-cutting platform docs still live under `nex/docs/specs/`.

Repo-boundary reference:

- [Package Standalone Repo Model](/Users/tyler/nexus/home/projects/nexus/packages/docs/PACKAGE_STANDALONE_REPO_MODEL.md)

Each app manifest root is also expected to carry:

- package-local `SKILL.md`
- manifest `skill` declaration that resolves to that file

## Canonical Authoring References

Start here for package-author rules:

- [Package Author Experience](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/package-author-experience.md)
- [Generated SDKs and Shared Package Kit](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/generated-sdks-and-shared-package-kit.md)
- [Hosted Package Ownership and Validation Model](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/hosted-package-ownership-and-validation-model.md)
- [Apps, Adapters, and Method Surfaces](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/apps-adapters-and-method-surfaces.md)
- [Package Method Catalog and IAM](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/package-method-catalog-and-iam.md)
- [Authorization Compiler](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/identity/authorization-compiler.md)

For hosted validation:

- [Frontdoor Hosted Package Live Testing](/Users/tyler/nexus/home/projects/nexus/nexus-frontdoor/docs/validation/FRONTDOOR_HOSTED_PACKAGE_LIVE_TESTING.md)

## What Every App Package Must Carry

At minimum:

- local spec
- local workplan
- local validation ladder
- `app.nexus.json`
- package-local `SKILL.md`
- repeatable package-release flow

## Validation Path

Every app should clear:

1. local contract/build/test proof
2. shared hosted lifecycle proof
3. app-specific ladder
4. authorization exposure proof

Do not claim an app is production-ready until all four are green.

## Current App Packages

### MoonSleep job families

All 27 workflows are inactive manifest entries. Lifecycle hooks register no work.
The incumbent owners retain their jobs, triggers and approval desks. Use synthetic
fixtures only. Run each command from the linked package root with Node 24 and npm.

| Package root under `packages/apps/` | Workflows | Offline test command | Current state | Additional cutover prerequisites |
| --- | ---: | --- | --- | --- |
| [moonsleep-claims/app](moonsleep-claims/app/) | 5 | `npm install --ignore-scripts --no-package-lock && npm test` | staged / inert — awaiting Wave 3 ownership cutover | [Keep relevance backfill inactive and investigator opt-in explicit](moonsleep-claims/app/docs/workplans/handoff.md) |
| [moonsleep-mail/app](moonsleep-mail/app/) | 4 | `npm ci --ignore-scripts && npm test` | staged / inert — awaiting Wave 3 ownership cutover | [Verify the mailbox registry and cursors, keep the classifier subscription off](moonsleep-mail/app/docs/workplans/ownership.md) |
| [moonsleep-supply-operations/app](moonsleep-supply-operations/app/) | 6 | `npm ci --ignore-scripts && npm test` | staged / inert — awaiting Wave 3 ownership cutover | [Verify six scoped host calls and worker grants](moonsleep-supply-operations/app/docs/workplans/handoff.md) |
| [moonsleep-customer-operations/app](moonsleep-customer-operations/app/) | 12 | `npm ci --ignore-scripts && npm test` | staged / inert — awaiting Wave 3 ownership cutover | [Verify bound sessions and workspace access](moonsleep-customer-operations/app/docs/workplans/handoff.md) |

#### Staged intake parity

Customer and Supply implement [Nex #1054](https://github.com/Napageneral/nex/pull/1054)
and [#1057](https://github.com/Napageneral/nex/pull/1057). After recording evidence,
intake checks the exact acceptance key. With a loop actor bound, it claims a
create-only cursor before dispatch.
One local writer per domain enters the claim at a time. Dispatch runs outside that
limit. Customer returns `customer_entity_id` even when dispatch is skipped.

Dispatch remains on by default. Only boolean `true` skips it. The Nex setting
`skip_inactive_situation_dispatch` takes precedence over the package spelling
`skip_situation_dispatch` when set. Skipping requires a loop actor for new claims.
No manifest sets either flag.

#### Wave 3 cutover prerequisites

- Verify Nex PostgreSQL steps 81–83 on the target database. Offline validation cannot confirm site state.
- On the target worker, verify each app admits a key only once across retries and mailbox
  copies even when `build_situation_v1` is disabled. Keep the builder for paired replay. Reconcile failed dispatches
  with desk outcomes and receipts before any redrive. Verify host bindings and worker grants in isolation.
- Rehearse the NX-P21 drain and rollback checklist before a separately authorized transfer.
  Capture every page of definitions, revisions, grants, schedules and subscriptions, plus cursors
  and pending effects. Fence producers, drain attempts and leases, then switch one owner per job.
  Preserve disabled states. Compare each row and check the first run for missed or duplicate effects.
  On failure, restore the captured rows and verify each one before resuming.

### Other examples

- [aix](/Users/tyler/nexus/home/projects/nexus/packages/apps/aix)
- [dispatch](/Users/tyler/nexus/home/projects/nexus/packages/apps/dispatch)
- [glowbot](/Users/tyler/nexus/home/projects/nexus/packages/apps/glowbot)
- [spike](/Users/tyler/nexus/home/projects/nexus/packages/apps/spike)
