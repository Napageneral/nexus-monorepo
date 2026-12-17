# MoonSleep Supply Operations

Stage 1 of T2-PR8 stages six module jobs for offline replay. **Do not install, activate, redrive or switch owners from this package.** The existing Supply Desk remains the only review and approval surface. The package has no UI, sending method, provider writer, effect executor, scheduler, database handle or credential resolver.

## What stays in place

Lane 28's standby census on 2026-12-16 found the following incumbent state. These observations are historical evidence. Recheck them before a handoff.

| Job | Incumbent | Packaged module | Responsibility |
| --- | --- | --- | --- |
| moonsleep.supply_operations.intake_v1 | active, 18 subscriptions | jobs/intake.ts | Admit supplier messages, maintain loops, retain history-only replay |
| moonsleep.supply_operations.build_situation_v1 | inactive | jobs/build-situation.ts | Seal evidence, inputs and occurrence references, key the turn |
| moonsleep.supply_operations.turn_v1 | inactive | jobs/turn.ts | Fold bursts, read through the child and manager, propose for review |
| moonsleep.supply_operations.agent_turn_v1 | inactive | jobs/agent-turn.ts | Read the day session outbox and reconcile decision admissions |
| moonsleep.supply_operations.agent_events_v1 | inactive | jobs/agent-events.ts | Track completed and outstanding intake runs, pause by default |
| moonsleep.supply_operations.agent_decision_v1 | inactive | jobs/agent-decision.ts | Validate a reading, record a pending proposal, update loop bookkeeping |

The incumbent has one disabled schedule and zero enabled schedules. All six package definitions are inactive metadata. Install, activate, deactivate, upgrade and uninstall check package identity and cancellation without accessing the runtime. They create, adopt, update and delete **zero** jobs, schedules or subscriptions. A failed hook leaves prior state intact, including when the old deactivate ran first. This avoids collisions with hidden internal names and preserves incumbent revisions, grants, cursors and receipts. The healthcheck only reports the package contract.

**Blocked dispatch.** Intake still invokes the configured Situation job for an admitted inbound with the original key and four-attempt request. A disabled-target refusal propagates. Only the original idempotency payload mismatch counts as an existing admission. Lane 28 saw 130 failed Supply situation runs in 24 hours. Reconcile individual intake outcomes, desk readings, held keys and receipts before an operational decision. Do not enable the target, redirect to another reader or replay the dead letters automatically.

## Runtime boundaries

The source baseline is [Nex 9c36fb02f7](https://github.com/Napageneral/nex/tree/9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96/src/api/internal-jobs). The package carries the supply workflows and the portions of the shared operations, cursor, mail, communication identity and session helpers they use. It has no sibling checkout dependency. The six module entry points enforce the per-job method lists in app.nexus.json through hooks/runtime-work.ts. Manifest definitions confer no Nex permissions. No-effect runs may record operational evidence, loop state, session turns and child admissions. Use the test runtime exclusively for replay.

- Preserve the logical Gmail message across mailbox copies and the individual source Records. Fold Alibaba companions within a conversation and retain the exact holding Record and attachment ID. A matching file hash elsewhere confers no access. The privileged inspect owner retains Nex #1048 occurrence verification and byte access. Jobs only use its inputs health read directly.
- Agent requests require non-delivery and no business effect. The signed-in desk owns each action-specific approval. A message, model assertion, capability label, draft or previous approval cannot authorize a send, payment, stock change or another action. Check the existing action receipt before any separately approved execution. Recover held child admissions by the original job and idempotency key. Keep historical run lookup available.
- The six scoped owner calls below are **proposed dependencies** for the two disabled turn workflows. This PR does not implement or grant them on a server. The owner must bind each request to the authorized job revision, reader, workspace, session and run. Neither a job nor an agent receives a database secret or chooses a host path.

| Required suffix under moonsleep.supply_operations | Owner contract |
| --- | --- |
| sessions.list | Return scoped session bindings for the configured reader and workspace |
| sessions.roles | Return bounded roles for rollover counts without transcript content |
| sessions.bind | Create or rebind only the configured reader session and acknowledge the exact session ID |
| workspace.prepare | Seed only missing files, preserve existing notes and link the day session |
| workspace.inputs | Read by run ID, return null on a miss, atomically seal and return the first complete snapshot |
| workspace.outbox | Read only this run's outbox in the session, then the registered workspace |

## Verification and handoff

Run `npm ci`, `npm run typecheck` and `npm test` in this directory. The fixtures provide agent replies and runtime results locally. The replay test pins all six workflow outputs to a comparison with the source handlers using the same fixtures and shared helper ports. It also checks repeatability, pending review and the original admissions. The prompt now requests the desk's `proposal_type` spelling while accepting historical envelopes. This changes the turn's prompt length from 8,937 to 8,955 bytes in the fixture. That metric is asserted separately from the source hashes. No live model, provider, site or historical queue was exercised.

Before any cutover, verify the six owner bindings and worker grants, including the configured child IDs. Follow NX-P21 with the verified site release wrapper, a full paged before-read and row-by-row after-read of jobs, schedules and subscriptions, and restoration on failure. Inventory revisions, scripts, attempts, retries, effects, cursors, serialization and rollback targets. Resolve the inactive dispatch with the desk owner. Fence producers, drain pinned work, compare no-effect replay, switch one owner, preserve disabled states and verify worker reload and the first controlled or natural run. Check for duplicate effects and missed events before retiring any internal branch.
