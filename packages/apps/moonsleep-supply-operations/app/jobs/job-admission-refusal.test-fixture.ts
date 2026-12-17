// The final worker bridge response, including the original reason used by the retry path.
export function finalAdmissionRefusal(reason = "idempotency_key_payload_mismatch") {
  return Object.assign(new Error(`jobs.invoke failed: Error: ${reason}`), {
    method: "jobs.invoke",
    code: "FAILED_PRECONDITION",
    status: 400,
    retryable: false,
  });
}
