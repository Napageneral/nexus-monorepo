import { readFileSync } from "node:fs";
import ts from "typescript";
import { mockInvoke, type Overrides } from "./context.test-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import {
  finalAdmissionRefusal,
  invokedEventRecordId,
} from "./job-admission-refusal.test-fixture.js";
import executeMoonSleepClaimsInvestigatorBackfill from "./investigator-backfill.js";
import { MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION } from "./investigator-contract.js";
import { sha256 } from "./mail-evidence.js";
import executeMoonSleepClaimsRelevanceBackfill from "./relevance-backfill.js";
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

describe.each([
  {
    name: "investigator",
    execute: executeMoonSleepClaimsInvestigatorBackfill,
    target: { investigator_job_id: "worker" },
    outstanding: 1,
    maximum: 8,
    cursorError: "scan cursor requires timestamp, received_at, and id",
    trigger: "claims.investigator.backfill",
    version: MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION,
  },
  {
    name: "relevance",
    execute: executeMoonSleepClaimsRelevanceBackfill,
    target: { classifier_job_id: "worker" },
    outstanding: 64,
    maximum: 64,
    cursorError:
      "scan cursor requires scan_before_timestamp, scan_before_received_at, and scan_before_id",
    trigger: "moonsleep_claims_relevance_backfill",
    version: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
  },
])("$name backfill bounds", (job) => {
  const { name, execute, target, outstanding, maximum, cursorError, trigger, version } = job;
  const base = { run_token: "pass", ...target };
  const bounds: [field: string, min: number, max: number, fallback: number][] = [
    ["step", 0, 1_000_000, 0],
    ["page_size", 1, 1_000, 1_000],
    ["remaining_enqueue_budget", 1, 100_000, 100_000],
    ["max_outstanding", 1, maximum, outstanding],
  ];
  if (name === "relevance") {
    bounds.push(["continuation_delay_ms", 250, 300_000, 1_000]);
    bounds.push(["minimum_timestamp_ms", 0, Number.MAX_SAFE_INTEGER, 0]);
  }

  async function refuse(input: Record<string, unknown>, message: string) {
    const invoke = vi.fn();
    const ctx = context({ invoke, input: { ...base, ...input } });
    await expect(execute(ctx)).rejects.toMatchObject({ message, retryable: false });
    expect(invoke).not.toHaveBeenCalled();
  }

  for (const [field, min, max] of bounds) {
    it.each([min - 1, max + 1, -1.9])(`refuses ${field}=%s before dispatch`, async (value) => {
      await refuse({ [field]: value }, `${field} must be between ${min} and ${max}`);
    });
  }

  it.each([
    { scan_before_timestamp: 1 },
    { scan_before_received_at: 2 },
    { scan_before_id: "id" },
    { scan_before_timestamp: 1, scan_before_received_at: 2 },
    { scan_before_timestamp: 1, scan_before_id: "id" },
    { scan_before_received_at: 2, scan_before_id: "id" },
    { scan_before_timestamp: 1, scan_before_id: "id", scan_before_received_at: "2" },
    { scan_before_received_at: 2, scan_before_id: "id", scan_before_timestamp: NaN },
  ])("refuses a partial cursor %j before dispatch", async (cursor) => {
    await refuse(cursor, cursorError);
  });

  it("truncates a negative fractional step toward zero before checking its lower bound", async () => {
    const invoke = router([]);
    const result = await execute(context({ invoke, input: { ...base, step: -0.9 } }));
    expect(result.step).toBe(-0);
    expect(result.enqueued).toBe(0);
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(["minimum", "maximum", undefined, "7", NaN, Infinity, -Infinity])(
    "preserves the continuation at %s",
    async (value) => {
      // Saturate the worker pool so the only simulated invocation is the next controller step.
      const invoke = router([], maximum);
      const expected: Record<string, number> = {};
      const input: Record<string, unknown> = {
        ...base,
        scan_before_timestamp: -3.9,
        scan_before_received_at: 2.7,
        scan_before_id: " cursor ",
      };
      for (const [field, min, max, fallback] of bounds) {
        expected[field] = value === "minimum" ? min : value === "maximum" ? max : fallback;
        input[field] = value === "minimum" || value === "maximum" ? expected[field] : value;
      }
      const ctx = context({ input, invoke });
      ctx.job.id = `claims-${name}-backfill`;
      vi.spyOn(Date, "now").mockReturnValue(0);
      const result = await execute(ctx);
      expect(result.step).toBe(expected.step);
      expect(result.enqueued).toBe(0);
      const step = expected.step + 1;
      expect(invoke.mock.calls.filter(([method]) => method === "jobs.invoke")).toStrictEqual([
        [
          "jobs.invoke",
          {
            job_id: ctx.job.id,
            trigger_source: trigger,
            input: {
              ...base,
              ...expected,
              step,
              scan_before_timestamp: -3,
              scan_before_received_at: 2,
              scan_before_id: "cursor",
              ...(name === "relevance" && {
                continue_automatically: true,
                partner_sender_domains: ["fedex.com", "ups.com", "wwex.com"],
                included_thread_ids: [],
                included_source_record_ids: [],
              }),
            },
            available_at: new Date(expected.continuation_delay_ms ?? 1_000).toISOString(),
            max_attempts: 4,
            idempotency_key: `moonsleep:claims-${name}-backfill:${version}:${sha256("pass")}:${step}`,
          },
        ],
      ]);
    },
  );
});

it("keeps both backfill import graphs acyclic and local to Claims", () => {
  const visited = new Set<string>();
  function visit(file: string, path: string[]) {
    expect(path).not.toContain(file);
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith("node:")) continue;
      expect(fileName).toMatch(/^\.\/[\w-]+\.js$/);
      visit(fileName.replace(/\.js$/, ".ts"), [...path, file]);
    }
  }
  visit("./investigator-backfill.ts", []);
  visit("./relevance-backfill.ts", []);
});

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

it.each([
  ["classifier_job_id", executeMoonSleepClaimsRelevanceBackfill],
  ["investigator_job_id", executeMoonSleepClaimsInvestigatorBackfill],
] as const)("admits no child on a full page for %s", async (target, execute) => {
  const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      expect(params.limit).toBe(1_000);
      return { runs: params.status === "queued" ? Array(1_000).fill({}) : [] };
    }
    if (method !== "jobs.invoke" || params.job_id !== "controller") {
      throw new Error("unexpected child or scan");
    }
    return { run: { id: "continuation" } };
  });
  const ctx = context({ invoke, input: { run_token: "batch", [target]: "child" } });
  ctx.job.id = "controller";
  ctx.job.config = { [target]: "child" };
  await expect(execute(ctx)).resolves.toMatchObject({ capacity_before: 0, enqueued: 0 });
  expect(invoke.mock.calls.filter(([method]) => method === "jobs.invoke")).toHaveLength(1);
});
