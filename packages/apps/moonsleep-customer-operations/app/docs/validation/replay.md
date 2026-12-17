# Customer replay coverage

Vitest uses synthetic records and fake attempts. The replacement-promise regression
pins the situation, proposal, graph requests and result from the Nex handler
with the same fake session. The prompt length is checked separately.

On a payload mismatch the staged intake looks up the original Situation run
by job ID and exact acceptance key. The tests cover a receipt without an input
payload and an empty result. Neither case admits a second child. This lookup
does not deduplicate intake when the builder is disabled. Prove one admission
across mailbox copies, concurrent retries and lost acknowledgements before transfer.
