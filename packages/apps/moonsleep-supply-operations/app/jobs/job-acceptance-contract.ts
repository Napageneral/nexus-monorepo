/**
 * The acceptance boundary refused a key that another admission holds with a different request. A
 * worker's execution envelope names its attempt, so the same child invoked from another run or
 * another attempt of the same run is refused this way even with identical input: the child was
 * admitted, by someone else. jobs.invoke answers the refusal as final (FAILED_PRECONDITION, never
 * retried), so a caller that can be that "someone else" must recover here, not on a later attempt.
 */
export function isIdempotencyPayloadMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("idempotency_key_payload_mismatch");
}
