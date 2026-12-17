import assert from "node:assert/strict";

const now = new Date("2026-08-12T12:00:00Z");
const writes = ["jobs.invoke", "agents.sessions.send", "derivedRecords.commit", "models.generateStructured"];

// Keep only the synthetic host's accepted requests across attempts. A failed
// acknowledgement must not cause a second acceptance under a different key.
export async function replay(jobs, scenario, refusal) {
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
  const classifier = jobs["relevance-classifier"].id;
  const investigator = jobs.investigator.id;
  const admission = jobs["relevance-backfill"].id;
  const config = {
    classifier_job_id: classifier, investigator_job_id: investigator,
    investigator_session_id: "test-session", admission_job_id: admission,
  };
  const empty = scenario === "empty";
  const quiet = scenario === "no-effect";
  const partial = scenario === "partial";
  if (quiet) {
    source.metadata.gmail_draft_label = true;
    derived.payload.assertion.deep_review_eligible = false;
  }
  if (partial) delete source.thread_id;
  if (scenario === "unreadable-holder") {
    Object.assign(source.metadata, { to: "test@example.org", message_id: "same" });
  }
  const accepted = new Map();
  const results = [];
  const completed = new Map();
  const original = Date.now;
  Date.now = () => now.getTime();
  try {
    async function run(name, input, attempt = 1) {
      const { handler, id, name: jobName } = jobs[name];
      const calls = [];
      const messages = [];
      const retry = scenario === "retryable" && attempt === 1;
      const duplicate = scenario === "duplicate" || scenario === "retryable";
      const invalid = scenario === "non-retryable";
      const jobConfig = { ...config };
      if (partial && name === "relevance-classifier") delete jobConfig.investigator_job_id;
      if (invalid) {
        if (name.endsWith("backfill")) input = { ...input, scan_before_timestamp: "42", scan_before_id: "x", scan_before_received_at: 1 };
        if (name === "relevance-classifier") input = { ...input, claims_admission: {} };
        if (name === "investigator") delete jobConfig.investigator_session_id;
        if (name === "workflow-health") delete jobConfig.admission_job_id;
      }

      async function invoke(method, params, service = false) {
        calls.push([method, structuredClone(params), service]);
        switch (method) {
          case "records.get": return empty ? {} : { record: params.id === derived.id ? derived : source };
          case "records.list":
            return { records: empty || params.before_id ? [] : [params.platform === "gmail" ? source : derived] };
          case "jobs.runs.list": {
            if (params.status !== "completed" || empty || quiet) return { runs: [] };
            const output = completed.get(params.job_definition_id);
            return { runs: output ? [{
              id: "run-" + params.job_definition_id,
              output_json: partial ? output : JSON.stringify(output),
            }] : [] };
          }
          case "jobs.idempotency.list": return { idempotency: scenario === "unhealthy" ? [{}] : [] };
          case "derivedRecords.lookup":
            return accepted.get(params.assertion_id) ?? null;
          case "models.generateStructured":
            return { value: decision, model: params.model, response_id: "r", request_sha256: "a".repeat(64), usage: {} };
          case "derivedRecords.commit": {
            const value = { record_id: name === "workflow-health" ? "health-1" : derived.id, assertion: params.assertion };
            if (name === "relevance-classifier") {
              derived.payload = { derivation: params, assertion: params.assertion };
            }
            accepted.set(params.assertion_id, value);
            break;
          }
          case "jobs.invoke":
          case "agents.sessions.send": {
            if (scenario === "refused") throw refusal("target_denied");
            if (scenario === "unreadable-holder") throw refusal();
            if (accepted.has(params.idempotency_key)) {
              if (method === "jobs.invoke") throw refusal();
              return { status: "queued" };
            }
            accepted.set(params.idempotency_key, structuredClone(params));
            break;
          }
          default: throw new Error("Unexpected call " + method);
        }
        // Lose the final acknowledgement, after the page and its continuation
        // were accepted. The retry must recognize both existing keys.
        if (retry && (name.endsWith("backfill") ? params.job_id === id :
            method !== "derivedRecords.commit" || name === "workflow-health")) {
          throw Object.assign(new Error("lost acknowledgement"), { retryable: true });
        }
        if (method === "derivedRecords.commit") return accepted.get(params.assertion_id);
        if (method === "agents.sessions.send") return { status: "queued" };
        return { run: { id: "queued-" + calls.length } };
      }

      const result = { name, attempt, calls, messages };
      results.push(result);
      try {
        result.output = await handler({
          job: { id, name: jobName, config: jobConfig }, input, now, invoke,
          log: { info: text => messages.push(["info", text]), warn: text => messages.push(["warn", text]) },
          derivedRecords: {
            lookup: params => invoke("derivedRecords.lookup", params, true),
            commit: params => invoke("derivedRecords.commit", params, true),
          },
          models: { generateStructured: params => invoke("models.generateStructured", params, true) },
        });
        completed.set(id, result.output);
      } catch (error) {
        result.error = { message: error.message, retryable: error.retryable, code: error.code, status: error.status };
      }
      const label = name + "/" + scenario;
      if (quiet || invalid || empty) assert.ok(calls.every(([method]) => !writes.includes(method)), label);
      if (retry) assert.equal(result.error?.retryable, true, label);
      else if (invalid || (empty && !name.endsWith("backfill")) || (quiet && name === "workflow-health") ||
               scenario === "refused" || scenario === "unreadable-holder") {
        assert.equal(result.error?.retryable, false, label);
      } else if (scenario === "unhealthy" && name === "workflow-health") {
        assert.match(result.error.message, /classifier_failures_present,investigator_failures_present/);
        assert.equal(calls.at(-1)[0], "derivedRecords.commit");
      } else assert.equal(result.output?.ok, true, label + " " + JSON.stringify(result.error));
      if (duplicate && attempt === 1) {
        const keys = [...accepted.keys()];
        assert.ok(keys.every(Boolean), label);
        const repeated = await run(name, input, 2);
        assert.deepEqual([...accepted.keys()], keys, label);
        if (name === "relevance-classifier") {
          assert.equal(repeated.output.reused_existing, true);
          assert.ok(!repeated.calls.some(([method]) => method === "models.generateStructured"));
        }
        return repeated;
      }
      return result;
    }

    const scan = { run_token: "sample", page_size: partial || quiet ? 2 : 1, max_outstanding: 2 };
    const event = record => ({ type: "record.ingested", properties: { platform: record.platform, record_id: record.id } });
    const child = (result, id) => result.calls.find(([method, params]) =>
      method === "jobs.invoke" && params.job_id === id)?.[1];
    const page = await run("relevance-backfill", scan);
    if (scenario === "unreadable-holder") {
      assert.ok(page.calls.some(([method, params]) => method === "jobs.runs.list" && params.idempotency_key));
      return results;
    }
    const classification = await run("relevance-classifier", child(page, classifier)?.input ?? { event: event(source) });
    const review = await run("investigator-backfill", { ...scan, investigator_job_id: investigator });
    const direct = child(classification, investigator);
    const backfilled = child(review, investigator);
    if (scenario === "full" || scenario === "duplicate" || scenario === "retryable") {
      assert.ok(child(page, classifier) && direct && backfilled);
      assert.deepEqual(direct, backfilled);
      assert.equal(review.output.already_admitted, 1);
      assert.equal(review.output.enqueued, 0);
    }
    if (partial) {
      assert.equal(direct, undefined);
      assert.ok(backfilled);
      assert.equal(page.output.corpus_pass_complete, true);
      assert.equal(review.output.corpus_pass_complete, true);
    }
    const turn = await run("investigator", (direct ?? backfilled)?.input ?? { event: event(derived) });
    if (scenario === "refused") return results;
    await run("workflow-health", {});
    if (scenario === "full") {
      assert.equal(turn.calls.at(-1)[0], "agents.sessions.send");
      assert.equal(turn.calls.at(-1)[1].deliver, false);
      for (const result of [page, review]) {
        const next = child(result, jobs[result.name].id);
        const resumed = await run(result.name, next.input);
        const read = resumed.calls.find(([method]) => method === "records.list")[1];
        assert.deepEqual([read.offset, read.before_timestamp, read.before_received_at, read.before_id],
          [0, source.timestamp, source.received_at, result === page ? source.id : derived.id]);
        assert.equal(resumed.output.corpus_pass_complete, true);
      }
    }
    return results;
  } finally {
    Date.now = original;
  }
}
