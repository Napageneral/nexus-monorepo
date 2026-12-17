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
found 236 dead-lettered Customer situation runs in 24 hours. The staged intake
claims a cursor when an actor is bound and dispatches by default. See the
[skip settings](../../INDEX.md#staged-intake-parity). This package does not
redrive those runs. Reconcile each against its intended desk result first.

- [Runtime boundaries and proposed host methods](docs/specs/runtime.md)
- [Offline tests](TESTING.md) and [replay coverage](docs/validation/replay.md)
- [Blocked handoff and rollback](docs/workplans/handoff.md)
