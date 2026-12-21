# WWEX SpeedShip source registration workplan

**Last Updated:** 2026-12-21

1. Run the [offline checks](../validation/package.md) against the candidate
   revision. Stop if setup accepts credentials or reports any write authority.
2. For a separately approved installation, verify the installed artifact digest
   against the reviewed revision before starting connection setup.
3. For a separately approved registration, use the [read-only setup
   fields](../specs/external-capture.md) with automatic activation disabled.
   Check the receipt for account `moonsleep-production`, service `speedship`,
   connection `moonsleep-wwex-speedship` and `automaticActivation: false`.

Stop at connection verification. Capture, invoice publication and reconciliation
have separate approval and validation steps.
