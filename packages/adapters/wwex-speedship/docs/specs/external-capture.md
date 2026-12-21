# WWEX SpeedShip external capture

**Status:** CANONICAL

**Last Updated:** 2026-12-21

---

The `wwex-speedship` adapter binds the external invoice collector to the
`speedship` service. Its only setup method, `wwex_speedship_external_capture`,
accepts four fields.

| Field | Required value |
| --- | --- |
| `account_id` | Stable account ID, stored in lowercase |
| `account_label` | Display label for the connection |
| `source_custody_ref` | Private reference starting with `private://wwex-speedship/` |
| `confirm_read_only_source` | `REGISTER_WWEX_SPEEDSHIP_EXTERNAL_CAPTURE_READ_ONLY` |

Setup rejects extra fields, including credentials. It returns connection
`moonsleep-wwex-speedship` and stores the account ID, label, custody reference
and source contract `moonsleep.wwex_speedship_capture.v1`.

Health confirms local configuration only. Backfill emits no records and the
monitor waits for cancellation. The collector handles browser access. A separate
publisher calls `record.ingest` once per invoice revision. The adapter has no
provider, source registration, Dispatch, Finance or Claims write authority.
