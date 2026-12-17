import { describe, expect, it, vi } from "vitest";
import type { MailWorker } from "./runtime.js";
import executeMoonSleepCommunicationProjectionBackfill from "./moonsleep-communication-projection-backfill.js";

function classifierRecord(
  id: string,
  sourceRecordId: string,
  timestamp = 1_000,
  receivedAt = 1_000,
): Record<string, unknown> {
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
        classifierRecord("classifier-1", sourceOne),
        classifierRecord("classifier-2", sourceTwo),
        {
          id: "other-derived",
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
