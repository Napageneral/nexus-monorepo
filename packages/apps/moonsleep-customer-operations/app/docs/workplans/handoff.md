# MoonSleep Customer Operations handoff remains blocked

The staged intake now deduplicates with a create-only cursor independent of
Situation dispatch. Offline replay covers the [dispatch settings and claim
order](../../../../INDEX.md#staged-intake-parity). Only the original intake run
can resume its claim.

Customer returns `customer_entity_id` for admitted form relays in either mode.
Legacy dispatch without a loop actor still relies on job acceptance alone.
Verify the actor binding before retiring the builder.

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
