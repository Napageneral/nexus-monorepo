# Mail validation

The reference is Napageneral/nex `9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96`.
The package ports the four internal job bodies and their contract tests.
The generic helper is `src/api/internal-jobs/mail-evidence.ts`. The two
registry digests come from `src/storage/postgres/operational-schema.ts`.

| Proof | Pass condition |
| --- | --- |
| Unit and contract tests | All four default exports run. Draft, automatic reply, malformed source, duplicate observation, relay and corrected-tag cases preserve their admission and evidence behavior. |
| Recovery | Both controllers resume the saved keyset after capacity exhaustion and duplicate admission. Only allowed methods and services reach the fake worker. |
| Lifecycle | Repeats, later pages, hidden short pages, duplicate definitions, enabled triggers and failed upgrade after deactivate leave the before-image unchanged. |
| Differential replay | The pinned manifest validator emits zero warnings or errors. The five hooks and healthcheck load. Eight synthetic runs match on returned values, ordered calls, model request, receipts and idempotency keys. |

These checks prove package behavior under fixtures. They do not establish
site permissions, live mail coverage, a release, or a safe ownership switch.
