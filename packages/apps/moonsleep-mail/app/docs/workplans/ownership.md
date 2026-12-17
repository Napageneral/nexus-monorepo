# T2-PR6 ownership handoff

Stage 1 ends at offline package proof. Keep all four internal routes and the
classifier subscription off. The following checks remain before a separate
handoff can retire the internal routes.

1. Reconcile the complete installed census, including hidden definitions,
   revisions, permissions, disabled triggers, script hashes, worker profiles,
   serialization, external callers, retries and effects. Keep historical runs
   readable and preserve their dispositions. A public list can filter rows.
2. Verify the active mailbox registry and checksum, cursor and owner IDs,
   including the exact allowed classifier and projector targets. Preserve
   current configuration and review input overrides before granting jobs.invoke.
3. Prove the selected revision's worker allowlist and attempt services on
   regular and fast workers. Manifest metadata alone grants no permission.
   Compare a bounded no-effect replay and save the exact rollback target.
4. Require NX-P21 release checks, a before-read, a restore path and a row-by-row
   after-read. Drain pinned work and switch a single owner. Confirm no enabled
   classifier subscription, missed event or duplicate effect.
5. Check the remaining Claims, Customer and Supply imports, the Customer
   Operations server methods and Operations loop evidence callers before
   removing core helpers. Preserve historical mailbox registry migrations.
