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
            runs: [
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
