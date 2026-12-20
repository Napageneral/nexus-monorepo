# MoonSleep Partner Desk contract

This package defines the deterministic projection for MoonSleep's supplier and
partner communications workspace. Its primary work object is an independently
tracked **Task**. A Task records the contribution still needed and who owes
it. One Alibaba or Gmail Conversation can contain many Tasks, and one source
message can update several Tasks. The contract identifies each Task by
`open_loop_id`.

The projection proves that:

- provider-native Conversations remain immutable evidence boundaries;
- reviewed Tasks can span several Conversations without
  inventing a cross-provider thread;
- categories and labels describe Tasks but never determine their lifecycle;
- only operator-reviewed identity, partner classification, coverage, and Task
  assertions enter the operational queue;
- every source record receives an explicit coverage disposition;
- resolved Tasks cite exact closure evidence;
- model proposals remain in review;
- no partner, purchasing, payment, inventory, shipment, or identity mutation is
  implied by the read projection.

The coverage inbox and proposal ledger add a separate pre-review layer:

- `moonsleep-partner-desk.source.inbox` returns one paginated list of committed
  Alibaba or Gmail source records with reviewed, proposed, conflicting, or
  unreviewed coverage state;
- immutable revisions sharing one provider logical-record identity collapse to
  one current inbox row, while the response preserves the revision count and
  selected head's exact source receipt;
- `moonsleep-partner-desk.proposal.commit` stores a replay-safe immutable
  proposal batch bound to every exact source-record revision;
- every proposal supplies exactly one coverage disposition per source record;
- overlapping proposal batches remain visible as conflicts rather than being
  resolved automatically;
- model or deterministic output never enters the operational queue until an
  authenticated operator commits a separate reviewed revision.

See [Testing](TESTING.md) for the current package checks and the historical
Nex fixture required for SQLite shadow and calibration proofs.

The canonical product and delivery plan is
[`docs/workplans/moonsleep-partner-desk.html`](../../../../docs/workplans/moonsleep-partner-desk.html).
