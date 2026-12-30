import { readFileSync } from "node:fs";
import { mockInvoke } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import executeMoonSleepClaimsWorkflowHealth from "./workflow-health.js";

const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
const staged = manifest["x-claims"];
const healthName = "moonsleep.claims.workflow_health_v1";
const health = staged.jobs[healthName];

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
    admissionOutputs?: readonly unknown[];
    observedVersion?: string;
    revoked?: boolean;
    page?: { job: string; status: string } & ({ size: number } | { response: unknown });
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
  const older = record("gmail:message:older", 700_000);
  const records = new Map(
    [raw, older, classified, investigator]
      .filter((value): value is ReturnType<typeof record> => value !== null)
      .map((value) => [value.id, value]),
  );
  const admissions = params.admissionOutputs ?? [
    { latest_admitted_source_record_id: raw.id },
  ];
  const completed = new Map([
    ["admission", admissions.map((output_json, index) => ({
      ...run(`admission-${index}`, raw.id), output_json,
    }))],
    ["classifier", classified ? [run("classifier-run", classified.id)] : []],
    ["investigator", investigator ? [run("investigator-run", investigator.id)] : []],
  ]);
  const counts = new Map([
    ["classifier", { queued: 2, running: 1, failed: params.classifierFailures ?? 0 }],
    ["investigator", { queued: 1, running: 0, failed: params.investigatorFailures ?? 0 }],
  ]);
  // This version belongs to the synthetic caller, never to a schedule or a completed run.
  const observedVersion = params.observedVersion ?? "0.1.0";
  const invoke = vi.fn(async (method: string, request: Record<string, unknown>) => {
    if (ctx.job.id !== "jobdef_moonsleep_claims_workflow_health_v1" ||
        ctx.job.name !== healthName || !health.runtime_method_allowlist.includes(method)) {
      throw new Error("unexpected health caller or method");
    }
    if (observedVersion !== manifest.version) throw new Error("stale Claims manifest");
    const page = params.page;
    if (page && request.job_definition_id === page.job && request.status === page.status) {
      expect(method).toBe(page.status === "failed" ? "jobs.idempotency.list" : "jobs.runs.list");
      expect(request).toStrictEqual({
        job_definition_id: page.job,
        status: page.status,
        limit: page.status === "completed" ? 100 : 1_000,
        offset: 0,
      });
      if ("response" in page) return page.response;
      const offset = Number(request.offset);
      const rows = Array(page.size).fill({}).slice(offset, offset + Number(request.limit));
      return page.status === "failed" ? { idempotency: rows } : { runs: rows };
    }
    if (method === "records.get") {
      const id = String(request.id);
      expect(request).toStrictEqual({ id });
      if (!records.has(id)) throw new Error("record outside grant");
      return { record: params.revoked && id === raw.id ? null : records.get(id) };
    }
    const job = String(request.job_definition_id);
    const status = request.status;
    if (method === "jobs.runs.list" && status === "completed" && completed.has(job)) {
      expect(request).toStrictEqual({ job_definition_id: job, status, limit: 100, offset: 0 });
      return { runs: completed.get(job) };
    }
    const count = counts.get(job);
    if (!count) throw new Error("job outside health scope");
    expect(request).toStrictEqual({ job_definition_id: job, status, limit: 1_000, offset: 0 });
    if (method === "jobs.runs.list" && (status === "queued" || status === "running")) {
      return { runs: Array.from({ length: count[status] }, () => ({ status })) };
    }
    if (method === "jobs.idempotency.list" && status === "failed") {
      return {
        idempotency: Array.from({ length: count.failed }, (_, index) => ({ id: `${job}-${index}` })),
      };
    }
    throw new Error(`unexpected health request ${method} ${status}`);
  });
  const ctx: JobScriptContext = {
    job: {
      id: "jobdef_moonsleep_claims_workflow_health_v1",
      name: healthName,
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
      commit: vi.fn<JobScriptContext["derivedRecords"]["commit"]>(async (request) => {
        expect(health.services).toStrictEqual(["derivedRecords.commit"]);
        expect(request).toMatchObject({
          producer_id: "moonsleep.claims.workflow_health",
          producer_version: "2026-08-11.1",
          assertion_id: expect.stringMatching(/^[a-f0-9]{64}$/),
          assertion: { admitted_claims_evidence: { source_record_id: request.source_record_id } },
        });
        const source = records.get(request.source_record_id);
        if (!source || (params.revoked && source === raw)) throw new Error("unauthorized coverage");
        return { record_id: "derived-health" };
      }),
    },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date("2026-08-11T12:05:00Z"),
  };
  return ctx;
}

describe("MoonSleep Claims workflow health", () => {
  it("keeps five inactive declarations without a schedule, subscription or observed run", async () => {
    expect(manifest.version).toBe("0.1.0");
    expect(Object.keys(staged.jobs)).toHaveLength(5);
    for (const job of Object.values(staged.jobs)) expect(job).toMatchObject({ status: "inactive" });
    expect(staged.schedules).toEqual([]);
    expect(staged.subscriptions).toEqual([]);
    const ctx = context({ admissionOutputs: [] });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow("no admitted Gmail");
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });

  it("skips malformed outputs and binds the first valid admission to its own source and run", async () => {
    const ctx = context({
      admissionOutputs: [
        [], null, "", "  ", "{", "[]", { latest_admitted_source_record_id: ["gmail:message:raw"] },
        { latest_admitted_source_record_id: " gmail:message:raw " },
        JSON.stringify({ latest_admitted_source_record_id: "gmail:message:older" }),
      ],
    });
    const selected = {
      source_record_id: "gmail:message:raw", source_timestamp_ms: 1_000_000,
      completed_scope_run_id: "admission-7", completed_at: "2026-08-11T12:00:00Z",
    };
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).resolves.toMatchObject({
      admitted_claims_evidence: selected,
      relevance_classification: {
        completed_run_id: "classifier-run", lag_ms: 50_000, queued_count: 2, running_count: 1,
      },
      investigator_dispatch: {
        completed_run_id: "investigator-run", queued_count: 1, running_count: 0,
      },
    });
    expect(ctx.derivedRecords.commit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0]).toMatchObject({
      source_record_id: selected.source_record_id,
      assertion: { admitted_claims_evidence: selected },
    });
  });

  it("skips a revoked admission without lending its timestamp or run to the next source", async () => {
    const ctx = context({
      revoked: true,
      admissionOutputs: [
        { latest_admitted_source_record_id: "gmail:message:raw" },
        JSON.stringify({ latest_admitted_source_record_id: "gmail:message:older" }),
      ],
      investigatorTimestamp: null,
    });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).resolves.toMatchObject({
      admitted_claims_evidence: {
        source_record_id: "gmail:message:older", source_timestamp_ms: 700_000,
        completed_scope_run_id: "admission-1",
      },
      relevance_classification: { lag_ms: 0 },
      investigator_dispatch: { completed_run_id: null, completed_at: null },
    });
  });

  it.each([
    [{ revoked: true }, "no admitted Gmail"],
    [{ observedVersion: "0.0.9" }, "stale Claims manifest"],
    [{ admissionOutputs: [{ latest_admitted_source_record_id: "gmail:message:foreign" }] },
      "record outside grant"],
  ] as const)("commits no coverage on %s", async (options, reason) => {
    const ctx = context(options);
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow(reason);
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });

  it("refuses an unlisted job instead of reusing investigator runs", async () => {
    const ctx = context();
    ctx.job.config.admission_job_id = "foreign";
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow("outside health scope");
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });

  it("reports a missing classifier run separately from investigator activity", async () => {
    const ctx = context({ classifiedTimestamp: null });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow("classification_watermark_missing");
    expect(vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0].assertion).toMatchObject({
      healthy: false,
      relevance_classification: { completed_run_id: null, completed_at: null },
      investigator_dispatch: { completed_run_id: "investigator-run" },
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

  it("commits evidence and fails the health check when classification is stale", async () => {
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

  it("commits healthy zero counts for explicit empty failure lists", async () => {
    const ctx = context();
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).resolves.toMatchObject({ healthy: true });
    expect(ctx.derivedRecords.commit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0].assertion).toMatchObject({
      healthy: true,
      relevance_classification: { failed_count: 0 },
      investigator_dispatch: { failed_count: 0 },
    });
  });

  it("commits unhealthy evidence before alerting on durable failures", async () => {
    const ctx = context({ classifierFailures: 1, investigatorFailures: 2 });
    await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow(
      "classifier_failures_present,investigator_failures_present",
    );
    expect(ctx.derivedRecords.commit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0].assertion).toMatchObject({
      healthy: false,
      issues: ["classifier_failures_present", "investigator_failures_present"],
      relevance_classification: { failed_count: 1 },
      investigator_dispatch: { failed_count: 2 },
    });
  });
});

describe("invalid Claims workflow pages", () => {
  for (const status of ["completed", "queued", "running", "failed"]) {
    const field = status === "failed" ? "idempotency" : "runs";
    const limit = status === "completed" ? 100 : 1_000;
    const first = run("valid-run", "gmail:message:classified");
    it.each([
      ["absent response", undefined],
      ["null response", null],
      ["primitive response", "invalid"],
      ["array response", []],
      ["missing list", {}],
      ["inherited list", Object.create({ [field]: [] })],
      ["null list", { [field]: null }],
      ["non-array list", { [field]: { length: 0 } }],
      ["null row", { [field]: [first, null] }],
      ["primitive row", { [field]: [first, 1] }],
      ["array row", { [field]: [first, []] }],
      ["oversized list", { [field]: Array(limit + 1).fill(first) }],
    ] as const)(`rejects ${status} %s without committing`, async (_, response) => {
      const ctx = context({ page: { job: "classifier", status, response } });
      await expect(executeMoonSleepClaimsWorkflowHealth(ctx)).rejects.toThrow(status);
      expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
    });
  }
});

describe("bounded Claims observations", () => {
  for (const [job, section] of [
    ["classifier", "relevance_classification"],
    ["investigator", "investigator_dispatch"],
  ]) {
    for (const status of ["queued", "running", "failed"]) {
      it.each([999, 1_000, 1_001, 2_501])(`${job} ${status} with %i rows`, async (size) => {
        const ctx = context({ page: { job, status, size } });
        const reads = vi.spyOn(ctx, "invoke");
        const result = executeMoonSleepClaimsWorkflowHealth(ctx);
        if (status === "failed") {
          await expect(result).rejects.toThrow(`${job}_failures_present`);
        } else {
          await expect(result).resolves.toMatchObject({ healthy: true });
        }
        const calls = reads.mock.calls.filter(([, args]) => args?.limit === 1_000);
        expect(calls).toHaveLength(6);
        expect(ctx.derivedRecords.commit).toHaveBeenCalledTimes(1);
        const { assertion } = vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0];
        expect(assertion).toMatchObject({
          [section]: { [status + "_count"]: Math.min(size, 1_000) },
        });
        if (size < 1_000) expect(assertion).not.toHaveProperty("count_lower_bounds");
        else expect(assertion.count_lower_bounds).toEqual([`${section}.${status}_count`]);
      });
    }
  }

  it("reuses exact retries and separates changes to time alone or count alone", async () => {
    async function observe(seconds: number, size: number) {
      const ctx = context({ page: { job: "classifier", status: "queued", size } });
      ctx.now.setUTCSeconds(seconds);
      await executeMoonSleepClaimsWorkflowHealth(ctx);
      return vi.mocked(ctx.derivedRecords.commit).mock.calls[0][0].assertion_id;
    }
    const id = await observe(0, 0);
    expect(await observe(0, 0)).toBe(id);
    expect(await observe(1, 0)).not.toBe(id);
    expect(await observe(0, 2)).not.toBe(id);
    expect(await observe(0, 1_000)).not.toBe(await observe(0, 999));
  });
});
