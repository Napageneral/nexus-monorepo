# MoonSleep Supply Operations handoff remains blocked

The staged intake now deduplicates with a create-only cursor independent of
Situation dispatch. Offline replay covers the [dispatch settings and claim
order](../../../../INDEX.md#staged-intake-parity). Only the original intake run
can resume its claim.

Verify the worker permits `jobs.runs.list` for exact acceptance keys, including
historical runs. Check Gmail logical message keys, Alibaba record keys and Place
mail that opens no loop.

Verify the [shared cutover prerequisites](../../../../INDEX.md#wave-3-cutover-prerequisites)
and [replay checks](../validation/replay.md) before transferring ownership.

Before any cutover, verify the six owner bindings and worker grants, including the configured child IDs. Follow NX-P21 with the verified site release wrapper, a full paged before-read and row-by-row after-read of jobs, schedules and subscriptions, and restoration on failure. Inventory revisions, scripts, attempts, retries, effects, cursors, serialization and rollback targets. Resolve the inactive dispatch with the desk owner. Fence producers, drain pinned work, compare no-effect replay, switch one owner, preserve disabled states and verify worker reload and the first controlled or natural run. Check for duplicate effects and missed events before retiring any internal branch.
