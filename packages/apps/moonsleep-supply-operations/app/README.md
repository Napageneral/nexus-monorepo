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

- [Runtime boundaries and proposed host methods](docs/specs/runtime.md)
- [Offline tests](TESTING.md) and [replay coverage](docs/validation/replay.md)
- [Blocked handoff and rollback](docs/workplans/handoff.md)
