# Customer replay coverage

Vitest uses synthetic records and fake attempts. The replacement-promise regression
pins the situation, proposal, graph requests and result from the Nex handler
with the same fake session. The prompt length is checked separately.

Intake checks the exact acceptance key without a job ID, status or payload filter.
Tests cover historical receipts, a payload mismatch with and without a receipt,
two mailbox copies with separate evidence, and retries after observation, loop
write and lost dispatch acknowledgement. Form relay tests require the same
`customer_entity_id` with and without a builder. A new claim without a loop
actor requires dispatch. Repeat the replay with the target worker before transfer.
