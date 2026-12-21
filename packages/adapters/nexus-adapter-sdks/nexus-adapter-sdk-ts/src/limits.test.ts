import { expect, it } from "vitest";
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
