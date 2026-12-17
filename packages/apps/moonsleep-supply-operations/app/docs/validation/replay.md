# Supply replay coverage

The fixtures provide agent replies and runtime results locally. The replay test pins all six workflow outputs to a comparison with the source handlers using the same fixtures and shared helper ports. It also checks repeatability, pending review and the original admissions. The prompt now requests the desk's `proposal_type` spelling while accepting historical envelopes. This changes the turn's prompt length from 8,937 to 8,955 bytes in the fixture. That metric is asserted separately from the source hashes. No live model, provider, site or historical queue was exercised.

The intake replay also exercises 19 concurrent attempts with dispatch skipped.
One shared key admits one run. Nineteen distinct keys admit all runs. Both cases
measure at most one concurrent cursor writer in the fixture. This does not measure
PostgreSQL pool usage. Unit tests cover Place mail, Alibaba keys, the default
dispatch request and the disabled-target refusal.

Before transfer, prove that concurrent mailbox copies admit only one logical input
while preserving evidence for each source Record. Repeat with Alibaba companion
messages, a lost acknowledgement and a disabled Situation target. Verify that
the desk sees one result and no automatic redrive.
