// The worker answers a refused admission with a final error.
export function finalAdmissionRefusal(reason = "idempotency_key_payload_mismatch") {
  return Object.assign(new Error(`jobs.invoke failed: Error: ${reason}`), {
    method: "jobs.invoke", code: "FAILED_PRECONDITION", status: 400, retryable: false,
  });
}

export function invokedEventRecordId(request: Record<string, unknown>): unknown {
  return (request.input as { event?: { properties?: { record_id?: unknown } } } | undefined)?.event
    ?.properties?.record_id;
}
