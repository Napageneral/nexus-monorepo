# MoonSleep Customer Operations handoff remains blocked

Require durable intake deduplication independent of Situation dispatch.
Verify the [shared cutover prerequisites](../../../../INDEX.md#wave-3-cutover-prerequisites)
and [replay checks](../validation/replay.md) before transferring ownership.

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
