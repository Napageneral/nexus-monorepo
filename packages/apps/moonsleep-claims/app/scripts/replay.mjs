// Nothing here connects to Nex. Record complete requests, including prompt bytes,
// continuation cursor, delivery flags, assertion identity and admission keys.
export async function replay(handler, job, name) {
  const now = new Date("2026-08-12T12:00:00Z");
  const source = {
    id: "gmail:message:sample", platform: "gmail", thread_id: "thread-1",
    timestamp: now.getTime(), received_at: now.getTime() + 1,
    content: "Sample parcel investigation", metadata: { from: "sample@ups.com" },
  };
  const decision = { relevance: "candidate", confidence: 0.9, reason: "Possible claim." };
  const derived = {
    ...source, id: "derived-1", platform: "nex-derived",
    payload: {
      derivation: {
        source_record_id: source.id, producer_id: "moonsleep.claims.gmail_relevance_classifier",
        producer_version: "2026-08-11.2.2026-08-11.2",
      },
      assertion: { decision, deep_review_eligible: true },
    },
  };
  const config = {
    classifier_job_id: "classifier", investigator_job_id: "investigator",
    investigator_session_id: "test-session", admission_job_id: "admission",
  };
  const record = name === "investigator" ? derived : source;
  const input = {
    run_token: "sample", page_size: 1,
    event: { type: "record.ingested", properties: { platform: record.platform, record_id: record.id } },
    claims_admission: {
      admission_basis: "partner_sender_domain", admission_reference: "ups.com", source_record_id: source.id,
    },
  };
  const calls = [];
  async function invoke(method, params) {
    calls.push([method, structuredClone(params)]);
    switch (method) {
      case "records.get": return { record: params.id === derived.id ? derived : source };
      case "records.list": return { records: [params.platform === "gmail" ? source : derived] };
      case "jobs.invoke": return { run: { id: "queued-" + calls.length } };
      case "jobs.runs.list":
        return { runs: params.status !== "completed" ? [] : [{
          id: "run-" + params.job_definition_id,
          output_json: JSON.stringify({ latest_admitted_source_record_id: source.id, source_record_id: source.id }),
        }] };
      case "jobs.idempotency.list": return { idempotency: [] };
      case "agents.sessions.send": return { status: "queued" };
      case "derivedRecords.lookup": return null;
      case "derivedRecords.commit": return { record_id: derived.id };
      case "models.generateStructured":
        return { value: decision, model: params.model, response_id: "r", request_sha256: "a".repeat(64), usage: {} };
      default: throw new Error("Unexpected call " + method);
    }
  }

  const original = Date.now;
  try {
    Date.now = () => now.getTime();
    const output = await handler({
      job: { ...job, config }, input, now, invoke, log: { info() {}, warn() {} },
      derivedRecords: {
        lookup: params => invoke("derivedRecords.lookup", params),
        commit: params => invoke("derivedRecords.commit", params),
      },
      models: { generateStructured: params => invoke("models.generateStructured", params) },
    });
    return { output, calls };
  } finally {
    Date.now = original;
  }
}
