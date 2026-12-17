# MoonSleep Customer Operations runtime boundaries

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
