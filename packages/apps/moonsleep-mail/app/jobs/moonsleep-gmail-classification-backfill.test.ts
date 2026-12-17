import { describe, expect, it, vi } from "vitest";
import type { MailWorker } from "./runtime.js";
import executeMoonSleepGmailClassificationBackfill from "./moonsleep-gmail-classification-backfill.js";

function baseContext(overrides: Partial<MailWorker> = {}): MailWorker {
  return {
    job: {
      id: "job-backfill",
      name: "moonsleep.communications.gmail_classification_backfill_v1",
      config: {},
    },
    input: {
      run_token: "cohort-1",
      classifier_job_id: "job-classifier",
      scan_offset: 0,
      step: 0,
      page_size: 100,
      remaining_enqueue_budget: 50,
      max_outstanding: 2,
      continuation_delay_ms: 1_000,
      continue_automatically: true,
    },
    invoke: vi.fn(),
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
}

function invokeRouter(
  records: Array<{
    id: string;
    platform: string;
    timestamp?: number;
    received_at?: number;
    metadata?: Record<string, unknown>;
  }>,
) {
  let nextRun = 0;
  return vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      return { runs: [] };
    }
    if (method === "records.list") {
      return { records };
    }
    if (method === "jobs.invoke") {
      nextRun += 1;
      return { run: { id: `queued-${nextRun}`, status: "queued" }, params };
    }
    throw new Error(`unexpected method ${method}`);
  });
}

describe("MoonSleep Gmail classification backfill controller", () => {
  it.each([
    { input: {}, limit: 100 },
    { input: { page_size: Number.NaN }, limit: 100 },
    { input: { page_size: "7" }, limit: 100 },
    { input: { page_size: 7.9 }, limit: 7 },
    { input: { page_size: 1 }, limit: 1 },
    { input: { page_size: 2 }, limit: 2 },
    { input: { page_size: 999 }, limit: 999 },
    { input: { page_size: 1_000 }, limit: 1_000 },
  ])("lists with the parsed page size for $input", async ({ input, limit }) => {
    const ctx = baseContext({ invoke: invokeRouter([]) });
    ctx.input = { run_token: "test", classifier_job_id: "job-classifier", ...input };
    await executeMoonSleepGmailClassificationBackfill(ctx);
    expect(ctx.invoke).toHaveBeenCalledWith("records.list", expect.objectContaining({ limit }));
  });

  it.each([0, 1001])("rejects page_size %i before any reads", async (page_size) => {
    const ctx = baseContext({ invoke: invokeRouter([]) });
    ctx.input = { run_token: "test", classifier_job_id: "job-classifier", page_size };
    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).rejects.toMatchObject({
      message: "page_size must be between 1 and 1000",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it.each([true, "false", false])("handles continue_automatically=%j at the cursor", async (flag) => {
    const invoke = invokeRouter([
      {
        id: "gmail:message:newer",
        platform: "gmail",
        timestamp: 3_000,
        received_at: 3_100,
      },
      {
        id: "gmail:message:older",
        platform: "gmail",
        timestamp: 2_000,
        received_at: 2_100,
      },
    ]);
    const result = await executeMoonSleepGmailClassificationBackfill(
      baseContext({
        input: {
          ...baseContext().input,
          run_token: "  cohort-1  ",
          page_size: 2,
          continue_automatically: flag,
          max_outstanding: 1,
        },
        invoke,
        derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
      }),
    );

    expect(result).toMatchObject({
      records_examined: 1,
      enqueued: 1,
      next_scan_cursor: {
        timestamp: 3_000,
        receivedAt: 3_100,
        id: "gmail:message:newer",
      },
    });
    const continuation = invoke.mock.calls.find(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "job-backfill",
    );
    if (flag === false) {
      expect(continuation).toBeUndefined();
      return;
    }
    expect(continuation?.[1]).toMatchObject({
      idempotency_key:
        "moonsleep:gmail-classification-backfill:2026-07-22.1.2026-07-22.2:f69b8c0c827251d9ad3256b8c25cd847137d155eafc10ac33b31ea40692e56c8:1",
      input: {
        scan_before_timestamp: 3_000,
        scan_before_received_at: 3_100,
        scan_before_id: "gmail:message:newer",
      },
    });
  });

  it("stops exactly at the requested enqueue budget", async () => {
    const invoke = invokeRouter([
      { id: "gmail:message:new-1", platform: "gmail" },
      { id: "gmail:message:new-2", platform: "gmail" },
    ]);
    const result = await executeMoonSleepGmailClassificationBackfill(
      baseContext({
        input: {
          ...baseContext().input,
          remaining_enqueue_budget: 1,
        },
        invoke,
        derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
      }),
    );
    expect(result).toMatchObject({
      records_examined: 1,
      enqueued: 1,
      remaining_enqueue_budget: 0,
      continuation_run_id: null,
    });
    expect(
      invoke.mock.calls.filter(
        ([method, params]) => method === "jobs.invoke" && params.job_id === "job-classifier",
      ),
    ).toHaveLength(1);
  });

  it("uses the same classifier idempotency key when a page is replayed", async () => {
    const collectKey = async () => {
      const invoke = invokeRouter([{ id: "gmail:message:repeat", platform: "gmail" }]);
      await executeMoonSleepGmailClassificationBackfill(
        baseContext({
          input: {
            ...baseContext().input,
            remaining_enqueue_budget: 1,
          },
          invoke,
          derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
        }),
      );
      const call = invoke.mock.calls.find(
        ([method, params]) => method === "jobs.invoke" && params.job_id === "job-classifier",
      );
      return call?.[1].idempotency_key;
    };
    const first = await collectKey();
    expect(first).toBe(
      "moonsleep:gmail-classifier:2026-07-22.1.2026-07-22.2:f3c428bd87b0549e176d156dd5863b2516c2facedcb68816a556c2387d7bccba",
    );
    expect(await collectKey()).toBe(first);
  });

  it("fails closed on an unbounded controller request", async () => {
    const context = baseContext({
      input: {
        ...baseContext().input,
        max_outstanding: 9,
      },
    });
    await expect(executeMoonSleepGmailClassificationBackfill(context)).rejects.toMatchObject({
      message: "max_outstanding must be between 1 and 8",
      retryable: false,
    });
  });

  it("classifies an observation when its canonical Gmail message is absent", async () => {
    let nextRun = 0;
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "jobs.runs.list") {
        return { runs: [] };
      }
      if (method === "records.list") {
        return {
          records: [
            {
              id: "gmail:message-observation:provider-only:observation-1",
              platform: "gmail",
              metadata: { message_id: "provider-only" },
            },
          ],
        };
      }
      if (method === "records.get") {
        expect(params).toEqual({ id: "gmail:message:provider-only" });
        throw new Error("record not found");
      }
      if (method === "jobs.invoke") {
        nextRun += 1;
        return { run: { id: `queued-${nextRun}` } };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const result = await executeMoonSleepGmailClassificationBackfill(
      baseContext({
        input: {
          ...baseContext().input,
          remaining_enqueue_budget: 1,
        },
        invoke,
        derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
      }),
    );
    expect(result).toMatchObject({
      records_examined: 1,
      canonical_duplicates_skipped: 0,
      enqueued: 1,
      remaining_enqueue_budget: 0,
    });
  });

  it("fails closed when canonical Gmail message lookup is unavailable", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "jobs.runs.list") {
        return { runs: [] };
      }
      if (method === "records.list") {
        return {
          records: [
            {
              id: "gmail:message-observation:provider-1:observation-1",
              platform: "gmail",
              metadata: { message_id: "provider-1" },
            },
          ],
        };
      }
      if (method === "records.get") {
        throw new Error("records.get failed: database unavailable");
      }
      throw new Error(`unexpected method ${method}`);
    });
    await expect(
      executeMoonSleepGmailClassificationBackfill(baseContext({ invoke })),
    ).rejects.toThrow("records.get failed: database unavailable");
  });
});
