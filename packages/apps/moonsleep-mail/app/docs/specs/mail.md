# Mail contract

All job names use the prefix `moonsleep.communications.`. The manifest's
`definitions.mailJobs` binds each name to a module, allowed runtime calls
and attempt services. These declarations carry no installation authority.
The module checks the name and calls only the listed methods. Derived record
lookup and commit and structured model generation use worker services.
No job takes a database credential.

| Job suffix | Contract |
| --- | --- |
| `gmail_classifier_v1` | Accept Gmail message revisions, skip drafts, exclude automatic replies deterministically and reuse classifier evidence. A configured projector receives a stable admission key even on replay. |
| `message_projector_v1` | Check classifier version and source. Collapse mailbox copies by RFC Message-ID. Preserve operator corrections in observation time and record ID order. Reuse committed assertions and retry their materialization. |
| `gmail_classification_backfill_v1` | Check canonical Gmail records before classifying observations. Respect capacity and budget. Only a confirmed missing record permits treating a failed lookup as absence. |
| `message_projection_backfill_v1` | Scan current classifier assertions and skip existing projections. Reconcile concurrent admissions by the original idempotency keys. |

Both scans retain the run token, step and complete timestamp, receipt-time
and record-ID cursor. A resumed keyset read uses offset zero. A partial cursor
fails before any read. The mail canonicalizer orders object keys recursively
with `localeCompare` and preserves array order.

Both communication-truth registry versions treat the two Tyler addresses as
actionable. Version 1 includes Casey as context. Version 2 adds hello and
support as context. The classifier direction list and Casey handoff policy
remain separate. The app neither seeds nor selects an active registry.

The lifecycle accepts only inactive package declarations with empty trigger
lists. Install, upgrade and activate inspect visible definitions for enabled
triggers. They refuse drift without changing any definition. Deactivate and
uninstall leave current owners intact. A failed lifecycle has no mail changes
to compensate. No projection authorizes identity, order selection, completion,
remedy or send.
