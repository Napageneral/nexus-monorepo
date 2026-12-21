# Claims job contract

Reference implementation is Napageneral/nex at `0d185df29b849ee919fb98b06b6f5fcf026e003e`.
The contract modules preserve the five original IDs, names and internal route strings for
comparison. Nex removed the unused ID and name exports. The validator checks those labels
against the original naming contract and compares every remaining export to Nex. Only the local default exports are candidate module handlers. The old internal
dispatcher, database reader and unrelated Gmail workflows stay out of the package.

All job names begin with `moonsleep.claims.`. The exact method lists in
[the manifest](../../app.nexus.json) are for `ctx.invoke`. The listed derived-record and
model services are separate runtime-provided job capabilities.

| Job | Entry condition | Result |
| --- | --- | --- |
| gmail_relevance_backfill_v1 | Inactive. Requires an operator run token and classifier ID. | Bounded Gmail scan, source scope, deduplication and keyset continuation. |
| gmail_relevance_classifier_v1 | Exact Gmail message ingestion and source admission. | Reuse or commit the versioned logical-email assertion. Only a configured investigator job receives eligible decisions. |
| persistent_investigator_v1 | Configured session, matching classifier producer and version, eligible decision. | Bounded chronological evidence for a proposal-only turn with delivery off. |
| investigator_backfill_v1 | Run token and explicit or configured investigator ID. | Versioned eligible evidence, one outstanding turn by default. Shares the classifier's investigator admission key. |
| workflow_health_v1 | Admission, classifier and investigator IDs. | Commit watermark evidence before reporting stale classification or durable failures. |

Preserve the existing mail hash ordering, evidence digests, producer and prompt versions,
admission keys, cursor fields, budgets and continuation delays. No handler adds a serialization
override. The installed serialization settings stay on the original definitions and revisions.

No handler needs a Claims owner lookup. Carrier case and incident resolution remains with
Nex's MoonSleep tenant owner, which verifies the read-only reader before calling
`getMoonSleepOwnerSubjectById` for `moonsleep.carrier_case` or `moonsleep.carrier_incident`.
No job receives this method, a database handle, a credential or a generic query grant.

## Health observations

A full first page means at least 1,000. Display ≥1,000 for each field path in
`count_lower_bounds`. Older evidence with an unmarked 1,000 may also be capped.
Queued and running count runs. Failed counts idempotency entries. The worker permits
only offset zero for these calls. Failure presence and watermark rules are unchanged.

The assertion ID hashes the complete canonical observation, including `checked_at`.
Identical retries reuse the same ID. A later observation or a count change gets its own
ID, including below the cap. Existing evidence and producer versions stay intact.
