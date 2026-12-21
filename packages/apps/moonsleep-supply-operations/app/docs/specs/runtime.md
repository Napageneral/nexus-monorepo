# MoonSleep Supply Operations runtime boundaries

The source baseline is [Nex 9c36fb02f7](https://github.com/Napageneral/nex/tree/9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96/src/api/internal-jobs). The package carries the supply workflows and the portions of the shared operations, cursor, mail, communication identity and session helpers they use. It has no sibling checkout dependency. The six module entry points enforce the per-job method lists in app.nexus.json through hooks/runtime-work.ts. Manifest definitions confer no Nex permissions. No-effect runs may record operational evidence, Task state (`nex.loop`), session turns and child admissions. Use the test runtime exclusively for replay.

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
