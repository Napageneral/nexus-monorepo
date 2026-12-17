# MoonSleep Customer Operations

Stage 1 pairs the twelve Customer Operations job names at Nex
`9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96` with one module script,
`jobs/index.ts`. The trusted job name selects the workflow. Both digest jobs
share the handler, with separate input, inspect focus and cursor identities.

## Ownership

The package has **no live owner role**. All twelve entries in
`app.nexus.json` under `definitions.runtimeWork` are inactive planning metadata.
All six schedule specifications are disabled. The five lifecycle hooks validate
the plan without registering, updating, disabling or deleting anything. They
cannot adopt an identically named definition or leave one disabled on failure.
The only exposed app method reads the local contract.

The December 16 Lane 28 snapshot found one active incumbent intake and eight
subscriptions, eleven inactive definitions and six disabled schedules. It also
found 236 dead-lettered Customer situation runs in 24 hours. The intake still
targets the disabled situation builder. This package neither repairs nor
redrives those runs. Reconcile each against its intended desk result first.

## What crosses the boundary

- The existing operator method sets, profiles, timeouts and internal route
  identities are paired with each job. The old routes are reference data.
  `hooks/runtime-work.ts` checks grants and limits downstream invocations.
  Only intake uses the worker's scoped derived-record lookup and commit service.
  There is no SQL driver, environment store, site token, role installer, model
  executor, or database connection in the job package.
- The operator still owns workspace, role, model, actor, downstream job IDs,
  mailbox predicates, and session policy. The host must verify every binding
  and enforce inspect-only tools, including on reused sessions. The app uses
  worker sessions with external delivery disabled.
- `required_host_methods` are **proposed interfaces**, separate from existing
  grants. The stage cannot run against an unchanged live host. The paired host
  must implement and authorize session binding and sandbox work first.
  `agents.sessions.bound.list` returns only the bound agent's workspace sessions.
  `bound.ensure` creates or rebinds the named session without replacing its
  conversation and confirms its ID. `bound.get` returns routing metadata for
  that session. The workspace calls check the working files, prepare links and
  the current policy checkout, read compaction state, record the policy read
  marker, and return just this run's outbox. The host resolves all paths and
  owns the policy source and permissions. An unavailable policy stops a turn.
  See `jobs/runtime.ts` and `jobs/moonsleep-customer-agent.ts` for wire shapes.
- The investigation returns a pending proposal, retains proposed promises and
  always returns an empty `loop.commitment_ids`. Its grants exclude commitment
  creation and observation commits. This preserves the safeguard for the 764
  historical commitments. It does not reconcile or rewrite them.
- The customer desk is the only approval writer. `jobs/decision.ts` checks the
  one-decision-per-run identity for offline replay. A job cannot approve or act.
  New approval items use `vector` and daily reviews use `review_type` under NX-P17.
  Historical approval tags remain readable. Verify downstream readers before
  switching. The investigation prompt changes by two bytes on the replay fixture.
- The promoted Nex PR 1044 loop, cursor, digest and mail-evidence functions are
  pinned locally for independent packaging. Validation compares them with Nex
  after import relocation. Replace the pins with a supported public export when
  one exists. Evidence identities, cursor keys, successor order and atomic close
  with the expected graph revision, facet revision and latest event stay intact.

## Local verification

Run in this directory with Node 22 or later and npm.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run validate
NEX_SOURCE=/path/to/existing/nex npm run validate
```

The last command reads the pinned Git objects for Nex's actual manifest validator
and shared primitives. No checkout or installation of Nex is required. Vitest
uses synthetic records and fake attempts. The replacement-promise regression
pins the situation, proposal, graph requests and result from the Nex handler
with the same fake session. The prompt length is checked separately.

## Handoff remains blocked

First resolve the failed dispatch and validate the proposed host capabilities,
worker grants, exact job revisions, mailbox predicates, reader compatibility
and evidence receipts in isolation. Before a separately authorized handoff,
re-read every page of definitions, schedules and subscriptions. Fence affected
producers, drain old attempts and leases, rehearse NX-P21 restoration from the
before-read, switch one owner and verify the first natural run or dry run.
Restore changed rows on failure and compare each with the before-read. Keep
disabled rows disabled. The release wrapper must cover failures across versions.
Retire the old tenant handlers only after proof. Shared helpers remain until
their last caller moves.
