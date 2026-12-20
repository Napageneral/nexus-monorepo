import assert from "node:assert/strict";

// Both sides receive fresh in-memory Records and a fixed clock. No worker,
// provider, model or database endpoint participates in the comparison.
export async function replay(handlers) {
  const results = [];
  const source = {
    id: "gmail:message:one",
    platform: "gmail",
    timestamp: 100,
    received_at: 101,
    sender_contact_id: "sender@example.com",
    receiver_contact_id: "casey@moonsleep.co",
    metadata: {
      from: "sender@example.com",
      to: "casey@moonsleep.co",
      message_id: "<one@example.com>",
      references: "<root@example.com>",
      body_text: "Where is my order?",
    },
  };
  const records = new Map([[source.id, source]]);
  const receipts = new Map();
  const seen = new Set();
  const calls = [];
  const clock = Date.now;
  const services = {
    async invoke(method, params) {
      calls.push([method, params]);
      switch (method) {
        case "records.get":
          assert(records.has(params.id));
          return { record: records.get(params.id) };
        case "records.list":
          return { records: [params.platform === "gmail" ? source : records.get("classified")] };
        case "jobs.runs.list":
          return { runs: [] };
        case "jobs.invoke":
          if (seen.has(params.idempotency_key)) throw new Error("idempotency_key_payload_mismatch");
          seen.add(params.idempotency_key);
          return { run: { id: "run-" + seen.size } };
        case "communications.messages.observe": {
          const replayed = seen.has(params.projection_record_id);
          seen.add(params.projection_record_id);
          return {
            observation_id: "observation",
            created: !replayed,
            became_current: !replayed,
            replayed,
          };
        }
        default:
          throw new Error(method);
      }
    },
    derivedRecords: {
      async lookup(params) {
        calls.push(["lookup", params]);
        return receipts.get(params.assertion_id) ?? null;
      },
      async commit({ assertion, ...derivation }) {
        calls.push(["commit", { assertion, derivation }]);
        assert(!receipts.has(derivation.assertion_id));
        const id = derivation.producer_id.endsWith("gmail_classifier") ? "classified" : "projected";
        const receipt = { record_id: id, assertion };
        receipts.set(derivation.assertion_id, receipt);
        records.set(id, {
          id,
          platform: "nex-derived",
          timestamp: 102,
          received_at: 103,
          payload: { assertion, derivation },
        });
        return receipt;
      },
    },
    models: {
      async generateStructured(request) {
        calls.push(["generateStructured", request]);
        return {
          model: request.model,
          request_sha256: "b".repeat(64),
          response_id: "fixture",
          usage: {},
          value: {
            tags: [
              { tag: "relationship:customer_support", confidence: 1, rationale: "Order question" },
            ],
            issue_summary: "Order status",
            customer_intent: "support_request",
            helpdesk_relevance: "include",
            review_required: false,
            review_reason: "none",
          },
        };
      },
    },
    log: { info() {}, warn() {} },
  };

  async function run(suffix, input) {
    const name = "moonsleep.communications." + suffix + "_v1";
    const job = {
      name,
      id: suffix,
      config: { classifier_job_id: "classifier", projector_job_id: "projector" },
    };
    const result = await handlers[name]({ job, input, ...services });
    results.push(structuredClone({ name, result, calls: calls.splice(0) }));
    return result;
  }

  const page = {
    run_token: "synthetic",
    page_size: 1,
    remaining_enqueue_budget: 3,
    continue_automatically: true,
  };
  const event = (platform, record_id) => ({
    type: "record.ingested",
    properties: { platform, record_id },
  });
  try {
    Date.now = () => 1_780_000_000_000;
    await run("gmail_classification_backfill", page);
    const retry = await run("gmail_classification_backfill", page);
    assert.equal(retry.already_admitted, 1);
    assert.equal(retry.continuation_already_admitted, true);
    const classify = { event: event("gmail", source.id) };
    await run("gmail_classifier", classify);
    assert.equal((await run("gmail_classifier", classify)).reused_existing, true);
    await run("message_projection_backfill", page);
    await run("message_projection_backfill", page);
    for (const [id, action] of [
      ["a", "remove"],
      ["b", "add"],
    ]) {
      records.set(id, {
        id,
        platform: "moonsleep-communication",
        payload: {
          source_record_id: source.id,
          record_family: "tag_correction",
          action,
          tag: "relationship:customer_support",
          actor_id: "reviewer",
          observed_at: "2026-07-23T00:00:00Z",
        },
      });
    }
    const project = {
      event: event("nex-derived", "classified"),
      correction_record_ids: ["b", "a"],
    };
    await run("message_projector", project);
    const saved = records.get("projected").payload.assertion;
    assert.deepEqual(saved.correction_record_ids, ["a", "b"]);
    assert.equal(
      saved.effective_tag_provenance["relationship:customer_support"].correction_record_id,
      "b",
    );
    assert.equal(saved.authority.send, false);
    const reused = await run("message_projector", {
      ...project,
      correction_record_ids: ["a", "b"],
    });
    assert.equal(reused.materialization_replayed, true);
    assert.equal(reused.reused_existing, true);
    return results;
  } finally {
    Date.now = clock;
  }
}
