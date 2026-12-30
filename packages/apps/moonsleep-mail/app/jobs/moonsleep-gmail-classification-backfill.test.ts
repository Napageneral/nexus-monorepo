import { setImmediate as nextTurn } from "node:timers/promises";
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

function message(messageId: string, timestamp: number) {
  return { id: `gmail:message:${messageId}`, platform: "gmail", timestamp, received_at: timestamp + 1 };
}

function observation(messageId: string, mailbox: number, timestamp = 100 - mailbox) {
  return {
    id: `gmail:message-observation:${messageId}:${mailbox}`,
    platform: "gmail",
    timestamp,
    received_at: timestamp + 1,
    metadata: { message_id: messageId },
  };
}

function invokeRouter(
  records: Array<{
    id: string;
    platform: string;
    timestamp: number;
    received_at: number;
    metadata?: Record<string, unknown>;
  }>,
  getRecord?: (id: string) => Promise<unknown>,
) {
  let nextRun = 0;
  return vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      return { runs: [] };
    }
    if (method === "records.list") {
      return { records };
    }
    if (method === "records.get" && getRecord) {
      return getRecord(String(params.id));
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

  it("checks the final row before even a canonical read in the first wave", async () => {
    const getRecord = vi.fn();
    const invoke = invokeRouter([observation("first", 1), message("bad", NaN)], getRecord);
    const ctx = baseContext({ invoke, input: { ...baseContext().input, max_outstanding: 1 } });
    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).rejects.toThrow(/records\.list/);
    expect(getRecord).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("stops exactly at the requested enqueue budget", async () => {
    const invoke = invokeRouter([
      message("new-1", 30),
      message("new-2", 20),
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
      const invoke = invokeRouter([message("repeat", 100)]);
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

  it("shares in-flight and completed canonical reads and admits in scan order", async () => {
    const getRecord = vi.fn(async (id: string) => ({ record: { id, platform: "gmail" } }));
    const first = message("first", 30);
    const second = { id: "gmail:message:second", platform: "gmail", timestamp: 20, received_at: 21 };
    const invoke = invokeRouter([
      observation("shared", 1),
      observation("shared", 2),
      observation("shared", 3),
      message("done", 40),
      first,
      second,
      { id: "gmail:message:later", platform: "gmail", timestamp: 10, received_at: 11 },
    ], getRecord);
    const completed: string[] = [];
    const lookup = vi.fn<MailWorker["derivedRecords"]["lookup"]>(async ({ source_record_id }) => {
      if (source_record_id === "gmail:message:done") {
        return { record_id: "derived", assertion: {} };
      }
      if (source_record_id === first.id) await nextTurn();
      completed.push(source_record_id);
      return null;
    });
    const result = await executeMoonSleepGmailClassificationBackfill(
      baseContext({ invoke, derivedRecords: { lookup, commit: vi.fn() } }),
    );

    expect(getRecord).toHaveBeenCalledExactlyOnceWith("gmail:message:shared");
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(completed).toEqual([second.id, first.id]);
    expect(invoke.mock.calls.filter(([method]) => method === "jobs.invoke").map(([, p]) => p))
      .toMatchObject([
        { job_id: "job-classifier", input: { event: { properties: { record_id: first.id } } } },
        { job_id: "job-classifier", input: { event: { properties: { record_id: second.id } } } },
        { job_id: "job-backfill", input: { scan_offset: 6, scan_before_id: second.id } },
      ]);
    expect(result).toMatchObject({
      records_examined: 6,
      canonical_duplicates_skipped: 3,
      already_classified: 1,
      enqueued: 2,
      remaining_enqueue_budget: 48,
      next_scan_offset: 6,
      next_scan_cursor: { timestamp: 20, receivedAt: 21, id: second.id },
    });
  });

  it.each(["canonical", "classification"])("bounds concurrent %s reads", async (stage) => {
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function read() {
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
    }
    const records = Array.from({ length: 17 }, (_, i) =>
      stage === "canonical" ? observation(String(i), 1, 100 - i) : message(String(i), 100 - i),
    );
    const invoke = invokeRouter(records, async (id) => {
      await read();
      return { record: { id, platform: "gmail" } };
    });
    const lookup = vi.fn(async () => {
      await read();
      return { record_id: "derived", assertion: {} };
    });
    const pass = executeMoonSleepGmailClassificationBackfill(baseContext({
      input: { ...baseContext().input, max_outstanding: 8 },
      invoke,
      derivedRecords: { lookup, commit: vi.fn() },
    }));
    await nextTurn();
    release();
    await expect(pass).resolves.toMatchObject({ records_examined: 17, enqueued: 0 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("shares a genuine miss but checks each observation and refreshes on the next page", async () => {
    const getRecord = vi.fn(async (id: string) => ({ record: { id, platform: "gmail" } }))
      .mockRejectedValueOnce(new Error("record not found"));
    const records = [observation("provider-only", 1), observation("provider-only", 2)];
    const invoke = invokeRouter(records, getRecord);
    const ctx = baseContext({
      input: { ...baseContext().input, remaining_enqueue_budget: 2 },
      invoke,
      derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
    });
    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).resolves.toMatchObject({
      records_examined: 2,
      canonical_duplicates_skipped: 0,
      enqueued: 2,
      remaining_enqueue_budget: 0,
    });
    expect(getRecord).toHaveBeenCalledExactlyOnceWith("gmail:message:provider-only");
    expect(vi.mocked(ctx.derivedRecords.lookup).mock.calls.map(([r]) => r.source_record_id))
      .toEqual(records.map((r) => r.id));
    expect(invoke.mock.calls.filter(([method]) => method === "jobs.invoke").map(([, p]) => p))
      .toMatchObject(records.map(({ id }) => ({
        job_id: "job-classifier",
        input: { event: { properties: { record_id: id } } },
      })));

    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).resolves.toMatchObject({
      canonical_duplicates_skipped: 2,
      enqueued: 0,
    });
    expect(getRecord).toHaveBeenCalledTimes(2);
  });

  it("stops before admitting a wave if a classification read fails", async () => {
    const invoke = invokeRouter([
      message("first", 30),
      message("second", 20),
    ]);
    const outage = new Error("classification lookup unavailable");
    const lookup = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(outage);
    const ctx = baseContext({ invoke, derivedRecords: { lookup, commit: vi.fn() } });
    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).rejects.toBe(outage);
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it.each([
    {},
    { record: null },
    { record: { id: "gmail:message:other", platform: "gmail" } },
    { record: { id: "gmail:message:shared", platform: "outlook" } },
  ])("rejects a broken shared canonical read %j before admitting the wave", async (response) => {
    const getRecord = vi.fn().mockResolvedValue(response);
    const invoke = invokeRouter([
      message("ready", 100),
      observation("shared", 1),
      observation("shared", 2),
    ], getRecord);
    const ctx = baseContext({
      input: { ...baseContext().input, max_outstanding: 3, page_size: 3 },
      invoke,
      derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
    });

    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).rejects.toThrow(
      "records.get did not return the requested canonical Gmail message",
    );
    expect(getRecord).toHaveBeenCalledExactlyOnceWith("gmail:message:shared");
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("propagates a shared canonical outage without admitting work or a continuation", async () => {
    const outage = new Error("records.get failed: database unavailable");
    const getRecord = vi.fn().mockRejectedValue(outage);
    const invoke = invokeRouter([observation("provider-1", 1), observation("provider-1", 2)], getRecord);
    const ctx = baseContext({ invoke });
    await expect(executeMoonSleepGmailClassificationBackfill(ctx)).rejects.toBe(outage);
    expect(getRecord).toHaveBeenCalledExactlyOnceWith("gmail:message:provider-1");
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });
});
