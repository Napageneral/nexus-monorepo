import { expect, it } from "vitest";
import { newRecord } from "./event.js";
import { createAdapterLogger } from "./logger.js";
import { pollBackfill } from "./monitor.js";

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
const record = (id: string) => newRecord("test", id).build();

it.each([
  { name: "A → A", next: ["A"], expected: ["poll A"], error: /cursor repeated/ },
  { name: "A → B → A", next: ["B", "A"], expected: ["poll A", "emit 1", "poll B"], error: /cursor repeated/ },
  { name: "A → B → B", next: ["B", "B"], expected: ["poll A", "emit 1", "poll B"], error: /cursor repeated/ },
  { name: "missing", next: [undefined], expected: ["poll A"], error: /missing backfill cursor/ },
  { name: "empty", next: [""], expected: ["poll A"], error: /missing backfill cursor/ },
  { name: "blank", next: ["B", " \t"], expected: ["poll A", "emit 1", "poll B"], error: /missing backfill cursor/ },
])("rejects $name without emitting the offending page or polling again", async ({ next, expected, error }) => {
  const calls: string[] = [];
  let index = 0;
  const run = pollBackfill({
    initialCursor: () => "A",
    poll: ({ cursor }) => {
      calls.push(`poll ${cursor}`);
      if (index >= next.length) throw new Error("unexpected poll");
      const continuation = next[index++];
      return { id: String(index), next: continuation };
    },
    items: (page) => [page.id],
    toRecord: ({ item }) => record(item),
    pageCursor: ({ page }) => page.next,
    hasMore: () => true,
  });

  await expect(run(ctx, window, (r) => calls.push(`emit ${r.payload.external_record_id}`))).rejects.toThrow(error);
  expect(calls).toEqual(expected);
});

it("withholds the entire page when the last item cycles back to the initial cursor", async () => {
  const calls: string[] = [];
  const run = pollBackfill({
    initialCursor: () => "A",
    poll: ({ cursor }) => {
      calls.push(`poll ${cursor}`);
      return ["B", "A"];
    },
    items: (page) => page,
    toRecord: ({ item }) => record(item),
    nextCursor: ({ item }) => item,
  });

  const result = run(ctx, window, (r) => calls.push(`emit ${r.payload.external_record_id}`));
  await expect(result).rejects.toThrow(/cursor repeated/);
  expect(calls).toEqual(["poll A"]);
});

it("uses the page cursor after item cursors and allows a terminal repeat in a single pass", async () => {
  const calls: string[] = [];
  const run = pollBackfill({
    initialCursor: () => "A",
    poll: ({ cursor }) => {
      calls.push(`poll ${cursor}`);
      return cursor === "A" ? "B" : "A";
    },
    items: (page) => ({
      *[Symbol.iterator]() {
        calls.push(`iterate ${page}`);
        yield "1";
        yield "2";
      },
    }),
    toRecord: ({ item }) => item === "1" ? [record("1a"), record("1b")] : record(item),
    nextCursor: ({ cursor, item }) => {
      calls.push(`item ${cursor} → ${item}`);
      return item;
    },
    pageCursor: ({ cursor, page }) => {
      calls.push(`page ${cursor} → ${page}`);
      return page;
    },
    hasMore: ({ cursor, itemCount }) => {
      calls.push(`more ${cursor} (${itemCount})`);
      return cursor === "B";
    },
  });

  await run(ctx, window, (r) => calls.push(`emit ${r.payload.external_record_id}`));
  expect(calls).toEqual([
    "poll A", "iterate B", "item A → 1", "item 1 → 2", "page 2 → B", "more B (2)",
    "emit 1a", "emit 1b", "emit 2",
    "poll B", "iterate A", "item B → 1", "item 1 → 2", "page 2 → A", "more A (2)",
    "emit 1a", "emit 1b", "emit 2",
  ]);
});

it("emits cursorless pages through the page ceiling without an extra poll", async () => {
  let polls = 0;
  const emitted: string[] = [];
  const run = pollBackfill({
    poll: () => ++polls,
    items: (page) => page === 1 || page === 100_000 ? [page] : [],
    toRecord: ({ item }) => record(String(item)),
    hasMore: ({ page }) => page < 100_000,
  });

  await run(ctx, window, (r) => emitted.push(r.payload.external_record_id));
  expect(polls).toBe(100_000);
  expect(emitted).toEqual(["1", "100000"]);
});
