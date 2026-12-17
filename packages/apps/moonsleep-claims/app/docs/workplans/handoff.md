# Deferred T2-PR5 handoff

Lane 28 observed four active definitions, inactive Gmail relevance backfill, no enabled
schedules or subscriptions, 466 historical runs and no in-flight work at its read point.
That observation was not a fence. The export omitted actual serialization-key values.

- Before a site operation, satisfy NX-P21, including verified release tooling, before and
  after readback and restoration on failure. Capture all pages of definitions, revisions,
  grants, triggers, bindings, hashes, serialization keys, cursor and rollback targets.
- Keep the old owner until approved replay and authorization checks pass. Reconcile effects,
  external callers, attempts and retries. Drain and fence old work before switching one owner
  per job. Carry the recorded disabled states forward, including relevance backfill, and
  preserve explicit investigator opt-in.
- Verify the scheduler and both worker paths, exact historical reads and a controlled
  no-effect run. Restore the captured state on failure and verify each row. Remove the old
  Core routes only after no outstanding work references them.

This package makes no release, worker, owner or Core change.
