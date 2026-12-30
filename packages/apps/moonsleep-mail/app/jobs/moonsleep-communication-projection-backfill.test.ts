import { describe, expect, it, vi } from "vitest";
import type { MailWorker } from "./runtime.js";
import classifyPage from "./moonsleep-gmail-classification-backfill.js";
import executeMoonSleepCommunicationProjectionBackfill from "./moonsleep-communication-projection-backfill.js";

function classifierRecord(
  id: string,
  sourceRecordId: string,
  timestamp = 1_000,
  receivedAt = 1_000,
) {
  return {
    id,
    platform: "nex-derived",
    timestamp,
    received_at: receivedAt,
    payload: {
      derivation: {
        producer_id: "moonsleep.communications.gmail_classifier",
        producer_version: "2026-07-22.1.2026-07-22.2",
        source_record_id: sourceRecordId,
      },
    },
  };
}

function context(params: {
  records?: Record<string, unknown>[];
  active?: number;
  projectedSourceIds?: Set<string>;
}): MailWorker {
  const active = params.active ?? 0;
  const invoke = vi.fn(async (method: string, request: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      return {
        runs: String(request.status) === "queued" ? Array.from({ length: active }, () => ({})) : [],
      };
    }
    if (method === "records.list") {
      return { records: params.records ?? [] };
    }
    if (method === "jobs.invoke") {
      return { run: { id: `run-${String(request.job_id)}` } };
    }
    throw new Error(`unexpected method ${method}`);
  });
  const lookup = vi.fn(async (identity: Record<string, unknown>) =>
    params.projectedSourceIds?.has(String(identity.source_record_id))
      ? { record_id: "projection-existing", assertion: {} }
      : null,
  );
  return {
    job: {
      id: "job-backfill",
      name: "moonsleep.communications.message_projection_backfill_v1",
      config: { projector_job_id: "job-projector" },
    },
    input: {
      run_token: "projection-backfill-test",
      page_size: 10,
      remaining_enqueue_budget: 10,
      max_outstanding: 4,
      continue_automatically: false,
    },
    invoke,
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup, commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
  };
}

describe("MoonSleep communication projection backfill", () => {
  it.each([
    { input: {}, limit: 100 },
    { input: { page_size: Number.NaN }, limit: 100 },
    { input: { page_size: "7" }, limit: 100 },
    { input: { page_size: 7.9 }, limit: 7 },
    { input: { page_size: 1 }, limit: 1 },
    { input: { page_size: 2 }, limit: 2 },
    { input: { page_size: 499 }, limit: 499 },
    { input: { page_size: 500 }, limit: 500 },
  ])("lists with the parsed page size for $input", async ({ input, limit }) => {
    const ctx = context({});
    ctx.input = { run_token: "test", ...input };
    await executeMoonSleepCommunicationProjectionBackfill(ctx);
    expect(ctx.invoke).toHaveBeenCalledWith("records.list", expect.objectContaining({ limit }));
  });

  it.each([0, 501])("rejects page_size %i before any reads", async (page_size) => {
    const ctx = context({});
    ctx.input = { run_token: "test", page_size };
    await expect(executeMoonSleepCommunicationProjectionBackfill(ctx)).rejects.toMatchObject({
      message: "page_size must be between 1 and 500",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("fails the step on any other refusal", async () => {
    const ctx = context({ records: [classifierRecord("classifier-1", "gmail:message:one")] });
    const answer = ctx.invoke;
    ctx.invoke = vi.fn(async (method: string, request: Record<string, unknown>) => {
      if (method === "jobs.invoke") {
        throw Object.assign(
          new Error("jobs.invoke failed: idempotency_key_job_definition_mismatch"),
          { retryable: false },
        );
      }
      return await answer(method, request);
    }) as MailWorker["invoke"];

    await expect(executeMoonSleepCommunicationProjectionBackfill(ctx)).rejects.toMatchObject({
      message: expect.stringContaining("idempotency_key_job_definition_mismatch"),
      retryable: false,
    });
  });

  it("queues only current Gmail classifier records and skips existing projections", async () => {
    const sourceOne = "gmail:message:one";
    const sourceTwo = "gmail:message:two";
    const ctx = context({
      records: [
        classifierRecord("classifier-1", sourceOne, 2_000, 2_010),
        classifierRecord("classifier-2", sourceTwo),
        {
          id: "other-derived",
          timestamp: 900,
          received_at: 910,
          platform: "nex-derived",
          payload: {
            derivation: {
              producer_id: "another.producer",
              producer_version: "1",
              source_record_id: "gmail:message:other",
            },
          },
        },
      ],
      projectedSourceIds: new Set([sourceTwo]),
    });

    await expect(executeMoonSleepCommunicationProjectionBackfill(ctx)).resolves.toMatchObject({
      records_examined: 3,
      unrelated_skipped: 1,
      already_projected: 1,
      enqueued: 1,
      corpus_pass_complete: true,
    });
    const projectorCalls = vi
      .mocked(ctx.invoke)
      .mock.calls.filter(
        ([method, request]) => method === "jobs.invoke" && request.job_id === "job-projector",
      );
    expect(projectorCalls).toHaveLength(1);
    expect(projectorCalls[0]?.[1]).toMatchObject({
      trigger_source: "moonsleep_communication_projection",
      input: {
        event: {
          type: "record.ingested",
          properties: { platform: "nex-derived", record_id: "classifier-1" },
        },
      },
      idempotency_key: expect.stringMatching(
        /^moonsleep:communication-projector:2026-07-23\.8:[0-9a-f]{64}$/,
      ),
    });
  });

  it.each([true, "false", false])("handles continue_automatically=%j at the cursor", async (flag) => {
    const ctx = context({
      records: [
        classifierRecord("classifier-newer", "gmail:message:newer", 3_000, 3_100),
        classifierRecord("classifier-older", "gmail:message:older", 2_000, 2_100),
      ],
    });
    ctx.input = {
      ...ctx.input,
      run_token: "  projection-backfill-test  ",
      page_size: 2,
      remaining_enqueue_budget: 10,
      max_outstanding: 1,
      continue_automatically: flag,
      continuation_delay_ms: 1_000,
    };

    await expect(executeMoonSleepCommunicationProjectionBackfill(ctx)).resolves.toMatchObject({
      records_examined: 1,
      enqueued: 1,
      next_scan_cursor: {
        timestamp: 3_000,
        receivedAt: 3_100,
        id: "classifier-newer",
      },
      continuation_run_id: flag === false ? null : "run-job-backfill",
    });
    const continuationCall = vi
      .mocked(ctx.invoke)
      .mock.calls.find(
        ([method, request]) => method === "jobs.invoke" && request.job_id === "job-backfill",
      );
    if (flag === false) {
      expect(continuationCall).toBeUndefined();
      return;
    }
    expect(continuationCall?.[1]).toMatchObject({
      idempotency_key:
        "moonsleep:communication-projection-backfill:2026-07-23.8:588246e7849e7f49e275dbb6c7405d4b1f62c16c8a4142155c99bc0a05607c71:1",
      input: {
        scan_before_timestamp: 3_000,
        scan_before_received_at: 3_100,
        scan_before_id: "classifier-newer",
      },
    });
  });

  it("rejects an unbounded or missing operator token without running", async () => {
    const ctx = context({});
    ctx.input = { run_token: "   " };
    await expect(executeMoonSleepCommunicationProjectionBackfill(ctx)).rejects.toMatchObject({
      message: "run_token must be a stable 1-128 character operator token",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });
});

// Exercise the shared scan contract through both handlers, with an admissible first row.
describe.each([
  {
    name: "moonsleep.communications.gmail_classification_backfill_v1",
    execute: classifyPage,
    child: "job-classifier",
    row: (key: string) => ({
      id: `gmail:message:${key}`, platform: "gmail", timestamp: 100, received_at: 110,
    }),
  },
  {
    name: "moonsleep.communications.message_projection_backfill_v1",
    execute: executeMoonSleepCommunicationProjectionBackfill,
    child: "job-projector",
    row: (key: string) => classifierRecord(`classifier-${key}`, `gmail:message:${key}`, 100, 110),
  },
])("$name scan and admission", ({ name, execute, child, row }) => {
  const boundary = row("c");
  const first = row("b");
  const second = row("a");
  const scan = {
    scan_offset: 9,
    scan_before_timestamp: boundary.timestamp,
    scan_before_received_at: boundary.received_at,
    scan_before_id: boundary.id,
  };

  function worker(records = [first, second], active = 0) {
    const ctx = context({ records, active });
    ctx.job.name = name;
    ctx.job.config.classifier_job_id = "job-classifier";
    ctx.input = {
      ...ctx.input, ...scan, page_size: 2, max_outstanding: 1, continue_automatically: true,
    };
    return ctx;
  }

  it.each([
    ["queued", {}],
    ["queued", { runs: null }],
    ["running", {}],
    ["running", { runs: { length: 0 } }],
  ] as const)("rejects invalid %s capacity %j before scanning", async (status, reply) => {
    const ctx = worker();
    ctx.invoke = vi.fn(async (_method, request) => request.status === status ? reply : { runs: [] });
    await expect(execute(ctx)).rejects.toMatchObject({
      message: expect.stringContaining("jobs.runs.list"), retryable: false,
    });
    expect(vi.mocked(ctx.invoke).mock.calls.map(([method]) => method))
      .toEqual(["jobs.runs.list", "jobs.runs.list"]);
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
  });

  it.each([
    ["missing records", {}],
    ["non-array records", { records: { length: 0 } }],
    ["oversized page", { records: [first, second, { ...first, timestamp: 99 }] }],
    ["null row", { records: [first, null] }],
    ["array row", { records: [first, []] }],
    ["missing timestamp", { records: [first, { ...second, timestamp: undefined }] }],
    ["string timestamp", { records: [first, { ...second, timestamp: "99" }] }],
    ["fractional timestamp", { records: [first, { ...second, timestamp: 99.5 }] }],
    ["unsafe timestamp", { records: [first, { ...second, timestamp: Number.MIN_SAFE_INTEGER - 1 }] }],
    ["missing received_at", { records: [first, { ...second, received_at: undefined }] }],
    ["nonfinite received_at", { records: [first, { ...second, received_at: NaN }] }],
    ["fractional received_at", { records: [first, { ...second, received_at: 109.5 }] }],
    ["missing id", { records: [first, { ...second, id: undefined }] }],
    ["blank id", { records: [first, { ...second, id: " " }] }],
    ["non-string id", { records: [first, { ...second, id: 1 }] }],
    ["duplicate tuple", { records: [first, { ...first }] }],
    ["repeated boundary", { records: [boundary] }],
    ["boundary at end", { records: [first, boundary] }],
    ["newer timestamp", { records: [{ ...first, timestamp: 101 }] }],
    ["newer received_at", { records: [{ ...first, received_at: 111 }] }],
    ["reversed id tie", { records: [second, first] }],
  ] as const)("rejects %s before lookups or invocations", async (_, reply) => {
    const ctx = worker();
    ctx.invoke = vi.fn(async (method) => method === "jobs.runs.list" ? { runs: [] } : reply);
    await expect(execute(ctx)).rejects.toMatchObject({
      message: expect.stringContaining("records.list"), retryable: false,
    });
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    expect(vi.mocked(ctx.invoke).mock.calls.map(([method]) => method))
      .toEqual(["jobs.runs.list", "jobs.runs.list", "records.list"]);
  });

  it("rejects a fractional starting cursor before reading", async () => {
    const ctx = worker();
    ctx.input.scan_before_received_at = 110.5;
    await expect(execute(ctx)).rejects.toMatchObject({ retryable: false });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("completes on an explicit empty page", async () => {
    const ctx = worker([]);
    await expect(execute(ctx)).resolves.toMatchObject({
      corpus_pass_complete: true, records_examined: 0, enqueued: 0, continuation_run_id: null,
    });
    expect(ctx.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("defers at the same boundary without listing records at zero capacity", async () => {
    const ctx = worker([], 1);
    await expect(execute(ctx)).resolves.toMatchObject({
      corpus_pass_complete: false, records_examined: 0, enqueued: 0,
      remaining_enqueue_budget: 10, continuation_run_id: "run-job-backfill",
    });
    expect(ctx.invoke).not.toHaveBeenCalledWith("records.list", expect.anything());
    expect(ctx.invoke).toHaveBeenCalledWith("jobs.invoke", expect.objectContaining({
      job_id: ctx.job.id, input: expect.objectContaining({ ...scan, step: 1 }),
    }));
  });

  it.each(["child", "continuation"])("requires a %s run id", async (target) => {
    for (const reply of [{}, { run: {} }, { run: { id: "  " } }, { run: { id: 1 } }]) {
      const ctx = worker();
      const answer = ctx.invoke;
      const jobId = target === "child" ? child : ctx.job.id;
      ctx.invoke = vi.fn(async (method, request) =>
        method === "jobs.invoke" && request.job_id === jobId ? reply : answer(method, request),
      );
      await expect(execute(ctx)).rejects.toMatchObject({
        message: expect.stringContaining("jobs.invoke"), retryable: false,
      });
      expect(vi.mocked(ctx.invoke).mock.calls.filter(([method]) => method === "jobs.invoke")
        .map(([, request]) => request.job_id)).toEqual(target === "child" ? [child] : [child, ctx.job.id]);
    }
  });

  it("admits ties in order and stops at the budget before a lower received_at", async () => {
    const ctx = worker([first, second, { ...row("z"), received_at: 109 }]);
    Object.assign(ctx.input, { page_size: 3, max_outstanding: 3, remaining_enqueue_budget: 2 });
    await expect(execute(ctx)).resolves.toMatchObject({
      corpus_pass_complete: false, records_examined: 2, enqueued: 2, remaining_enqueue_budget: 0,
      next_scan_cursor: { timestamp: 100, receivedAt: 110, id: second.id },
    });
    expect(vi.mocked(ctx.derivedRecords.lookup).mock.calls.map(([request]) => request.source_record_id))
      .toEqual(["gmail:message:b", "gmail:message:a"]);
    expect(vi.mocked(ctx.invoke).mock.calls.filter(([method]) => method === "jobs.invoke")
      .map(([, request]) => request)).toMatchObject([first, second].map(({ id }) => ({
        job_id: child, input: { event: { properties: { record_id: id } } },
      })));
  });

  it("replays the same keys and rechecks a payload mismatch without spending budget", async () => {
    const ctx = worker([first]);
    ctx.input.page_size = 1;
    const answer = ctx.invoke;
    const admitted = new Set<unknown>();
    ctx.invoke = vi.fn(async (method, request) => {
      if (method === "jobs.invoke") {
        if (admitted.has(request.idempotency_key)) throw new Error("idempotency_key_payload_mismatch");
        admitted.add(request.idempotency_key);
      }
      return answer(method, request);
    });
    await expect(execute(ctx)).resolves.toMatchObject({ enqueued: 1, remaining_enqueue_budget: 9 });
    await expect(execute(ctx)).resolves.toMatchObject({
      enqueued: 0, already_admitted: 1, remaining_enqueue_budget: 10,
      continuation_already_admitted: true, continuation_run_id: null,
    });
    expect(admitted.size).toBe(2);
    expect(ctx.derivedRecords.lookup).toHaveBeenCalledTimes(3);
  });
});
