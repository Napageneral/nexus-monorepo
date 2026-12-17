# Validation ladder

1. Run [the local checks](../../TESTING.md). Compare five handlers against the pinned Nex source
   through the ten offline scenarios, including consumption of both continuations. Unit tests separately cover
   draft exclusion, wrong source and producer, conflicting copies, admission races,
   opt-in refusal, failed health checks and lifecycle failures.
2. Before release, prove the site upgrade guard and restore on an isolated installation with
   the actual worker profiles. Compare old and new jobs and every trigger row on success and
   forced failure. Repeat with hidden internal definitions and a blank catalog.
3. Prove runtime method denial, subject-owner isolation, no provider writes, replay against
   reviewed history and readback of old revisions. Test both worker paths and the scheduler.
4. Require the [handoff evidence](../workplans/handoff.md) before any retirement.

Only step 1 is covered by this package. A synthetic comparison cannot certify live grants,
delivery, database permissions, current queue state or fleet readiness.
