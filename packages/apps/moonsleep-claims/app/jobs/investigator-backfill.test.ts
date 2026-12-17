import { mockInvoke, type Overrides } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import {
  finalAdmissionRefusal,
  invokedEventRecordId,
} from "./job-admission-refusal.test-fixture.js";
import executeMoonSleepClaimsInvestigatorBackfill from "./investigator-backfill.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
} from "./relevance-classifier-contract.js";

function context(overrides: Overrides = {}): JobScriptContext {
  return {
    job: {
      id: "claims-investigator-backfill",
      name: "claims-investigator-backfill",
      description: null,
      config: { investigator_job_id: "claims-investigator" },
    },
    input: { run_token: "claims-review-calibration-v1" },
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date(0),
    ...overrides,
    invoke: mockInvoke(overrides.invoke ?? vi.fn()),
  };
}

function relevanceRecord(id: string, timestamp: number, deepReviewEligible = true) {
  return {
    id,
    platform: "nex-derived",
    timestamp,
    received_at: timestamp + 1,
    payload: {
      derivation: {
        producer_id: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
        producer_version: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
        source_record_id: `gmail:message:${id}`,
      },
      assertion: {
        decision: { relevance: deepReviewEligible ? "candidate" : "not_relevant" },
        deep_review_eligible: deepReviewEligible,
      },
    },
  };
}

function router(records: unknown[], active = 0) {
  return vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      return params.status === "queued"
        ? { runs: Array.from({ length: active }, (_, index) => ({ id: `active-${index}` })) }
        : { runs: [] };
    }
    if (method === "records.list") {
      return { records };
    }
    if (method === "jobs.invoke") {
      return { run: { id: `run-${String(params.job_id)}` } };
    }
    throw new Error(`unexpected method ${method}`);
  });
}

describe("MoonSleep Claims investigator backfill", () => {
  it("covers investigations another run admitted and yields to an admitted next step", async () => {
    const answer = router([
      relevanceRecord("derived-classified-live", 200),
      relevanceRecord("derived-fresh", 100),
    ]);
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "jobs.invoke" && params.job_id === "claims-investigator-backfill") {
        // An earlier attempt of this step queued step 1 before it was interrupted.
        throw finalAdmissionRefusal();
      }
      if (method === "jobs.invoke" && invokedEventRecordId(params) === "derived-classified-live") {
        // The relevance classifier queued this investigation when it committed the record.
        throw finalAdmissionRefusal();
      }
      return await answer(method, params);
    });
    const ctx = context({ invoke });

    await expect(executeMoonSleepClaimsInvestigatorBackfill(ctx)).resolves.toMatchObject({
      records_examined: 2,
      already_admitted: 1,
      enqueued: 1,
      corpus_pass_complete: false,
      continuation_run_id: null,
      continuation_already_admitted: true,
    });
    expect(ctx.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("step 1 is already admitted"),
    );
  });

  it("queues only exact versioned candidates and uncertainty, never negative assertions", async () => {
    const unrelated = relevanceRecord("wrong-version", 30);
    unrelated.payload.derivation.producer_version = "old";
    const invoke = router([
      relevanceRecord("candidate", 50, true),
      relevanceRecord("negative", 40, false),
      unrelated,
    ]);
    const result = await executeMoonSleepClaimsInvestigatorBackfill(
      context({ invoke, input: { run_token: "filter", max_outstanding: 8 } }),
    );
    expect(result).toMatchObject({
      records_examined: 3,
      enqueued: 1,
      negative_skipped: 1,
      unrelated_skipped: 1,
    });
    const calls = invoke.mock.calls.filter(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "claims-investigator",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toMatchObject({
      trigger_source: "claims.relevance.candidate",
      input: {
        event: {
          properties: { platform: "nex-derived", record_id: "candidate" },
        },
      },
      idempotency_key: expect.stringMatching(/^moonsleep:claims-investigator:/),
    });
  });
});

it("requires a configured or explicitly selected investigator", async () => {
  const invoke = vi.fn();
  const ctx = context({ invoke });
  ctx.job.config = {};
  await expect(executeMoonSleepClaimsInvestigatorBackfill(ctx))
    .rejects.toMatchObject({ message: "investigator_job_id is required", retryable: false });
  expect(invoke).not.toHaveBeenCalled();
});
