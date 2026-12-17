import { mockInvoke } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import executeMoonSleepClaimsWorkflowHealth from "./workflow-health.js";

function record(id: string, timestamp: number) {
  return {
    id,
    platform: "gmail",
    timestamp,
    received_at: timestamp + 1,
    metadata: { label_ids: ["INBOX"] },
  };
}

function run(id: string, sourceRecordId: string, completedAt = "2026-08-11T12:00:00Z") {
  return {
    id,
    status: "completed",
    output_json: JSON.stringify({ source_record_id: sourceRecordId }),
    completed_at: completedAt,
    created_at: completedAt,
  };
}

function context(
  params: {
    admissionOutputs?: unknown[];
    rawTimestamp?: number;
    classifiedTimestamp?: number | null;
    investigatorTimestamp?: number | null;
    classifierFailures?: number;
    investigatorFailures?: number;
  } = {},
): JobScriptContext {
  const raw = record("gmail:message:raw", params.rawTimestamp ?? 1_000_000);
  const classified =
    params.classifiedTimestamp === null
      ? null
      : record("gmail:message:classified", params.classifiedTimestamp ?? 950_000);
  const investigator =
    params.investigatorTimestamp === null
      ? null
      : record("gmail:message:investigated", params.investigatorTimestamp ?? 900_000);
  const records = new Map(
    [raw, classified, investigator]
      .filter((value): value is ReturnType<typeof record> => value !== null)
      .map((value) => [value.id, value]),
  );
  const invoke = vi.fn(async (method: string, request: Record<string, unknown>) => {
    if (method === "records.get") {
      return { record: records.get(String(request.id)) };
    }
    if (method === "jobs.runs.list") {
      const jobId = String(request.job_definition_id);
      const status = String(request.status);
      if (status === "completed") {
        if (jobId === "admission") {
          return {
            runs: params.admissionOutputs?.map((output_json) => ({ output_json })) ?? [
              {
                ...run("admission-run", raw.id),
                output_json: JSON.stringify({ latest_admitted_source_record_id: raw.id }),
              },
            ],
          };
        }
        if (jobId === "classifier") {
          return { runs: classified ? [run("classifier-run", classified.id)] : [] };
        }
        return { runs: investigator ? [run("investigator-run", investigator.id)] : [] };
      }
      return { runs: [] };
    }
    if (method === "jobs.idempotency.list") {
      const count =
        String(request.job_definition_id) === "classifier"
          ? (params.classifierFailures ?? 0)
          : (params.investigatorFailures ?? 0);
      return {
        idempotency: Array.from({ length: count }, (_, index) => ({ id: `failed-${index}` })),
      };
    }
    throw new Error(`unexpected method ${method}`);
  });
  return {
    job: {
      id: "claims-health",
      name: "claims-health",
      description: null,
      config: {
        classifier_job_id: "classifier",
        admission_job_id: "admission",
        investigator_job_id: "investigator",
        max_classification_lag_ms: 100_000,
      },
    },
    input: {},
    invoke: mockInvoke(invoke),
    models: { generateStructured: vi.fn() },
    derivedRecords: {
      lookup: vi.fn(),
      commit: vi.fn().mockResolvedValue({ record_id: "derived-health" }),
    },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date("2026-08-11T12:05:00Z"),
  };
}

describe("MoonSleep Claims workflow health", () => {
  it("skips malformed outputs and accepts an already decoded admission", async () => {
    const ctx = context({
      admissionOutputs: [
        [], null, "", "  ", "{", "[]", { latest_admitted_source_record_id: ["gmail:message:raw"] },
        { latest_admitted_source_record_id: " gmail:message:raw " },
      ],
    });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).resolves.toMatchObject({
      admitted_claims_evidence: { source_record_id: "gmail:message:raw" },
    });
  });

  it.each([
    { value: 60_000.9, expected: 60_000 },
    { value: "60000", expected: 900_000 },
    { value: NaN, expected: 900_000 },
    { value: Infinity, expected: 900_000 },
    { value: null, expected: 900_000 },
  ])("resolves the lag limit for $value", async ({ value, expected }) => {
    const ctx = context({ investigatorTimestamp: -3.75 });
    ctx.job.config.max_classification_lag_ms = value;
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).resolves.toMatchObject({
      max_classification_lag_ms: expected,
      investigator_dispatch: { source_timestamp_ms: -3, received_at_ms: -2 },
    });
  });

  it("refuses a fractional lag below the minimum before reading any jobs", async () => {
    const ctx = context();
    ctx.invoke = vi.fn();
    ctx.job.config.max_classification_lag_ms = 59_999.99;
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toMatchObject({
      message: "max_classification_lag_ms must be between one minute and one day",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("commits evidence and fails the scheduled run when classification is stale", async () => {
    const ctx = context({ classifiedTimestamp: 800_000 });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow(
      "classification_watermark_stale",
    );
    expect(ctx.derivedRecords.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        assertion: expect.objectContaining({
          healthy: false,
          issues: ["classification_watermark_stale"],
        }),
      }),
    );
  });

  it("alerts on durable classifier or investigator failures", async () => {
    const ctx = context({ classifierFailures: 1, investigatorFailures: 2 });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow(
      "classifier_failures_present,investigator_failures_present",
    );
  });
});
