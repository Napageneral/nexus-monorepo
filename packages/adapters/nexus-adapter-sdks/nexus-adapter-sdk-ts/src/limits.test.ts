import { expect, it, vi } from "vitest";
import { createAdapterLogger } from "./logger.js";
import { pollBackfill } from "./monitor.js";
import { withRetry } from "./retry.js";

const ctx = {
  client: undefined,
  connectionId: "test",
  signal: new AbortController().signal,
  runtime: null,
  log: createAdapterLogger({ verbose: false }),
  stdout: process.stdout,
  stderr: process.stderr,
};
const window = { since: new Date(0) };

it("rejects a cycle through the initial cursor without requesting it again", async () => {
  const requests: unknown[] = [];
  const run = pollBackfill({
    initialCursor: () => "a",
    poll: ({ cursor }) => {
      requests.push(cursor);
      if (requests.length > 2) throw new Error("unexpected request");
      return cursor === "a" ? "b" : "a";
    },
    items: () => [],
    toRecord: () => null,
    pageCursor: ({ page }) => page,
    hasMore: () => true,
  });
  await expect(run(ctx, window, () => {})).rejects.toThrow(/cursor/);
  expect(requests).toEqual(["a", "b"]);
});

it("rejects a missing continuation when the adapter uses cursors", async () => {
  let calls = 0;
  const run = pollBackfill({
    poll: () => ++calls,
    items: () => [],
    toRecord: () => null,
    pageCursor: () => undefined,
    hasMore: () => calls < 2,
  });
  await expect(run(ctx, window, () => {})).rejects.toThrow(/cursor/);
  expect(calls).toBe(1);
});

it.each([true, false])("bounds cursorless backfills, complete at limit = %s", async (complete) => {
  let calls = 0;
  const run = pollBackfill({
    poll: () => ++calls,
    items: () => [],
    toRecord: () => null,
    hasMore: () => calls < 100_000 || (!complete && calls === 100_000),
  });
  const result = run(ctx, window, () => {});
  if (complete) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow(/page limit/);
  expect(calls).toBe(100_000);
});

it("allows a terminal page to keep the previous item cursor", async () => {
  let processed = 0;
  const run = pollBackfill({
    poll: ({ cursor }) => (cursor === undefined ? [1, 2] : []),
    items: (page) => page,
    toRecord: () => {
      processed++;
      return null;
    },
    nextCursor: ({ item }) => item,
  });
  await run(ctx, window, () => {});
  expect(processed).toBe(2);
});

it.each([Infinity, NaN, 2 ** 53])("rejects unsafe attempt counts (%s) before work", async (attempts) => {
  let calls = 0;
  await expect(withRetry(async () => ++calls, { attempts })).rejects.toThrow(/attempts/);
  expect(calls).toBe(0);
});

it("honors the attempt budget even if retry is always requested", async () => {
  let calls = 0;
  const work = async () => {
    calls++;
    throw new Error("unavailable");
  };
  const options = { attempts: 3, shouldRetry: () => true, maxDelayMs: 0, initialDelayMs: 0 };
  await expect(withRetry(work, options)).rejects.toThrow("unavailable");
  expect(calls).toBe(3);
});

it("rejects before starting or classifying work when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const work = vi.fn(async () => "unexpected");
  const shouldRetry = vi.fn(() => true);
  const onRetry = vi.fn();

  await expect(withRetry(work, { signal: controller.signal, shouldRetry, onRetry }))
    .rejects.toBe(controller.signal.reason);
  expect(work).not.toHaveBeenCalled();
  expect(shouldRetry).not.toHaveBeenCalled();
  expect(onRetry).not.toHaveBeenCalled();
});

it.each(["onRetry", "backoff"])("stops before another attempt when aborted during %s", async (phase) => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const work = vi.fn().mockRejectedValue(new Error("unavailable"));
    const shouldRetry = vi.fn(() => true);
    const onRetry = vi.fn(async () => {
      await Promise.resolve();
      if (phase === "onRetry") controller.abort(reason);
    });
    const result = withRetry(work, { signal: controller.signal, initialDelayMs: 100, shouldRetry, onRetry });
    if (phase === "backoff") {
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort(reason);
    }

    await expect(result).rejects.toBe(reason);
    expect(work).toHaveBeenCalledTimes(1);
    expect(shouldRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(work).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("returns the next successful attempt after backoff", async () => {
  vi.useFakeTimers();
  try {
    const work = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue("ready");
    const result = withRetry(work, { signal: new AbortController().signal, initialDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(99);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ready");
    expect(work).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("propagates the original failure when shouldRetry declines", async () => {
  const error = new Error("permanent failure");
  const work = vi.fn().mockRejectedValue(error);
  const onRetry = vi.fn();
  await expect(withRetry(work, { shouldRetry: () => false, onRetry })).rejects.toBe(error);
  expect(work).toHaveBeenCalledTimes(1);
  expect(onRetry).not.toHaveBeenCalled();
});
