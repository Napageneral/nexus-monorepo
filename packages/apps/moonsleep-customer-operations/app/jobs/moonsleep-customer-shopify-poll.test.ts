import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import { shopifyOrderEvents, shopifyOrderRow } from "./moonsleep-customer-shopify-poll.js";
import execute from "./index.js";

const ACTOR = `entity_observed_${"b".repeat(40)}`;
const R1 = `record_${"1".repeat(64)}`;
const R2 = `record_${"2".repeat(64)}`;
const R3 = `record_${"3".repeat(64)}`;

function orderRecord(id: string, row: Record<string, unknown>, sequence: number) {
  return {
    id,
    platform: "shopify",
    source_record_type: "shopify.order",
    provider_record_id: `order:${String(row.order_id)}`,
    scan_sequence: sequence,
    source_timestamp: 1_700_000_000_000 + sequence,
    metadata: { row, immutable_record_payload_sha256: "e".repeat(64) },
  };
}

const PLAIN = orderRecord(
  R1,
  {
    order_id: "1",
    name: "#1",
    financial_status: "paid",
    cancelled_at: null,
    source_name: "web",
  },
  10,
);
const CANCELLED = orderRecord(
  R2,
  {
    order_id: "2",
    name: "#2",
    financial_status: "refunded",
    cancelled_at: "2026-09-15T01:00:00Z",
    customer_email: "a@example.com",
    source_name: "web",
  },
  11,
);
const INVOICE_PAID = orderRecord(
  R3,
  {
    order_id: "3",
    name: "#3",
    financial_status: "paid",
    cancelled_at: null,
    source_name: "shopify_draft_order",
    customer_email: "b@example.com",
  },
  12,
);
/** A later Record of the same cancelled order (Shopify re-emits the order on every update). */

function shopifyFake(options: {
  records: () => ReturnType<typeof orderRecord>[];
  failObserveOnceFor?: string;
  failObserveAlwaysFor?: string;
}) {
  const attachments = new Map<
    string,
    { id: string; revision: number; values: Record<string, unknown> }
  >();
  const loops = new Map<string, Record<string, unknown>>();
  const loopCalls: Record<string, unknown>[] = [];
  let failOnce = options.failObserveOnceFor ?? null;
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "graph.configurations.register":
        return { replayed: true };
      case "facets.definitions.get":
        return { definition: { id: params.id } };
      case "facets.attachments.get": {
        const row = attachments.get(String(params.id));
        if (!row) {
          throw new Error("object_not_found: Facet Attachment not found");
        }
        return { attachment: row };
      }
      case "facets.attachments.create": {
        const row = {
          ...params,
          id: String(params.id),
          revision: 1,
          values: params.values as Record<string, unknown>,
        };
        attachments.set(String(params.id), row);
        return { attachment: row };
      }
      case "facets.attachments.revise": {
        const row = attachments.get(String(params.id))!;
        row.revision += 1;
        row.values = params.values as Record<string, unknown>;
        return { attachment: row };
      }
      case "records.scan": {
        const after = Number(params.after_scan_sequence);
        const all = options.records().filter((r) => r.scan_sequence > after);
        return {
          records: all,
          next_scan_sequence: all.length ? all.at(-1)!.scan_sequence : after,
        };
      }
      case "contacts.observe": {
        if (failOnce && params.contact_id === failOnce) {
          failOnce = null;
          throw new Error("runtime unavailable (transient)");
        }
        if (options.failObserveAlwaysFor && params.contact_id === options.failObserveAlwaysFor) {
          throw new Error("identity refused (permanent)");
        }
        return {
          canonical_entity_id: `entity_observed_${String(params.contact_id).replace(/[^a-z]/gu, "")}`,
        };
      }
      case "loops.get": {
        const loop = loops.get(String(params.id));
        if (!loop) {
          throw new Error("object_not_found: loop");
        }
        return { loop };
      }
      case "loops.create": {
        loopCalls.push(params);
        const loop = {
          id: String(params.id),
          revision: 1,
          lifecycle_state: "open",
        };
        loops.set(loop.id, loop);
        return { loop };
      }
      case "memory.evidence.foundation.create":
        return { sets: [{ set: { id: "evidence_set_1" } }] };
      case "memory.evidence.observations.head.get":
        return { item: null };
      case "memory.evidence.observations.commit":
        return {
          item: {
            observation: { id: "observation_1" },
            receipt: { receipt_id: "evidence_commit_receipt_1" },
          },
        };
      case "graph.relationships.assert":
        return { relationship: { id: "rel" } };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  return { invoke, attachments, loopCalls };
}

function context(
  invoke: JobScriptContext["invoke"],
  config: Record<string, unknown> = {},
): JobScriptContext {
  return {
    job: {
      id: "shopify",
      name: "moonsleep.customer_operations.shopify_poll_v1",
      description: null,
      config: {
        agent_entity_id: "agent-uuid",
        loop_actor_entity_id: ACTOR,
        events_after_ms: 0,
        pages_per_run: 20,
        ...config,
      },
    },
    run: {
      id: "jobrun-shopify-1",
      trigger_source: "schedule",
      created_at: new Date(5_000).toISOString(),
    },
    execution: {} as JobScriptContext["execution"],
    abortSignal: new AbortController().signal,
    input: {},
    invoke,
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: new Date(1_700_000_000_000 + 60_000),
  } as JobScriptContext;
}

describe("MoonSleep customer Shopify poll", () => {
  it("keeps the original order row and accepts only finite timestamps, including zero", () => {
    const row = { ...INVOICE_PAID.metadata.row, order_id: " 3 ", name: 42, customer_email: null };
    const record = {
      ...INVOICE_PAID,
      metadata: { row: [null, row] },
      payload: { source_metadata: { payload_metadata: { row } } },
      timestamp: 17,
    };
    expect(shopifyOrderRow(record)).toBe(row);
    for (const source_timestamp of [0, NaN, Infinity, -Infinity, "0", null]) {
      const at = source_timestamp === 0 ? 0 : 17;
      expect(shopifyOrderEvents({ ...record, source_timestamp })).toMatchObject([
        { key: "invoice_paid:3", order_reference: "3", customer_email: null, occurred_at: at, event_at: at },
      ]);
    }
  });

  it.each([new Error("offline"), "offline"])(
    "counts malformed scan entries and parks the same event for a thrown %s",
    async (failure) => {
      const fake = shopifyFake({ records: () => [] });
      const ctx = context(mockInvoke(async (method, params) => {
        if (method === "records.scan") {
          return { records: [null, [CANCELLED], 0, CANCELLED], next_scan_sequence: 11 };
        }
        if (method === "contacts.observe") throw failure;
        return fake.invoke(method, params);
      }));
      expect(await execute(ctx)).toMatchObject({
        records_scanned: 4,
        after_scan_sequence: 11,
        pending_retries: 1,
        errors: ["#2 cancellation: offline (attempt 1)"],
      });
      const cursor = fake.attachments.get(`${ACTOR}:input_cursor:shopify`)!;
      expect(cursor).toMatchObject({ idempotency_key: `${ACTOR}:shopify:${ctx.now.getTime()}` });
      expect(JSON.parse(String(cursor.values.summary_json)).pending).toMatchObject([
        { event: { key: "cancellation:2" }, attempts: 1, last_error: "offline" },
      ]);
    },
  );

  it("keeps only cancellations and paid draft-order invoices, once per order", () => {
    expect(shopifyOrderEvents(PLAIN)).toEqual([]);
    expect(shopifyOrderEvents(CANCELLED)).toMatchObject([
      {
        event: "cancellation",
        order_reference: "#2",
        customer_email: "a@example.com",
        key: "cancellation:2",
      },
    ]);
    expect(shopifyOrderEvents(INVOICE_PAID)).toMatchObject([
      { event: "invoice_paid", key: "invoice_paid:3" },
    ]);
  });

  it("parks a failed event for retry and never lets it block the Records behind it", async () => {
    const fake = shopifyFake({
      records: () => [PLAIN, CANCELLED, INVOICE_PAID],
      failObserveOnceFor: "a@example.com",
    });
    // Run 1: #2 fails and is parked in pending; the cursor still advances over the whole scan
    // and #3 is processed, so a failed event never blocks the Records behind it.
    const first = await execute(context(fake.invoke));
    expect(first).toMatchObject({
      ok: true,
      after_scan_sequence: 12,
      loops_touched: 1,
      pending_retries: 1,
      input_events: [{ change: "invoice_paid", order_reference: "#3" }],
    });
    expect(first.errors).toEqual([expect.stringContaining("#2 cancellation: runtime unavailable")]);
    // Run 2: the pending #2 is retried first (observe now succeeds); the scan finds nothing new.
    const second = await execute(context(fake.invoke));
    expect(second).toMatchObject({
      records_scanned: 0,
      after_scan_sequence: 12,
      loops_touched: 1,
      pending_retries: 0,
      input_events: [{ change: "cancellation", order_reference: "#2" }],
      errors: [],
    });
  });

  it("keeps a permanently failing event visible as abandoned, and never drops it", async () => {
    const fake = shopifyFake({
      records: () => [PLAIN, CANCELLED, INVOICE_PAID],
      failObserveAlwaysFor: "a@example.com",
    });
    let last: Record<string, unknown> = {};
    for (let run = 1; run <= 21; run += 1) {
      last = await execute(context(fake.invoke));
    }
    expect(last).toMatchObject({
      after_scan_sequence: 12,
      pending_retries: 0,
      abandoned: 1,
      abandoned_events: [
        {
          order_reference: "#2",
          event: "cancellation",
          attempts: 20,
          last_error: expect.stringContaining("identity refused"),
        },
      ],
      input_events: [],
    });
    const summary = JSON.parse(
      String(fake.attachments.get(`${ACTOR}:input_cursor:shopify`)?.values.summary_json),
    );
    expect(summary.abandoned).toHaveLength(1);
    expect(summary.pending).toHaveLength(0);
    // The invoice behind it was processed on the first run.
    expect(fake.loopCalls.map((call) => call.loop_category)).toEqual(["customer"]);
  });

  it("honours the keys a previous cursor already processed, including the legacy seen_keys form", async () => {
    const fake = shopifyFake({
      records: () => [PLAIN, CANCELLED, INVOICE_PAID],
    });
    fake.attachments.set(`${ACTOR}:input_cursor:shopify`, {
      id: `${ACTOR}:input_cursor:shopify`,
      revision: 1,
      values: {
        input: "shopify",
        cursor_json: JSON.stringify({ after_scan_sequence: 0 }),
        summary_json: JSON.stringify({
          seen_keys: ["cancellation:2"],
          seen_events: [{ key: "invoice_paid:3", at: 1 }],
        }),
        updated_at: 1,
      },
    });
    const result = await execute(context(fake.invoke));
    expect(result).toMatchObject({
      records_scanned: 3,
      loops_touched: 0,
      input_events: [],
      seen_events: 2,
    });
    const summary = JSON.parse(
      String(fake.attachments.get(`${ACTOR}:input_cursor:shopify`)?.values.summary_json),
    );
    // Both survive the upgrade, stamped as processed now, never as old.
    expect(summary.seen_events.map((e: { key: string }) => e.key).toSorted()).toEqual([
      "cancellation:2",
      "invoice_paid:3",
    ]);
    expect(
      summary.seen_events.every((e: { seen_at: number }) => e.seen_at >= 1_700_000_000_000),
    ).toBe(true);
  });

  it("never opens a loop for an event that happened before the floor, and still advances the cursor", async () => {
    const fake = shopifyFake({
      records: () => [PLAIN, CANCELLED, INVOICE_PAID],
    });
    // The cancellation happened 2026-09-15T01:00Z (its cancelled_at); the invoice's Record time is
    // 1_700_000_000_012. A floor just after the cancellation puts both in history.
    const result = await execute(
      context(fake.invoke, {
        events_after_ms: Date.parse("2026-09-15T01:00:00Z") + 1,
      }),
    );
    expect(result).toMatchObject({
      after_scan_sequence: 12,
      skipped_before_floor: 2,
      loops_touched: 0,
      input_events: [],
    });
    expect(fake.loopCalls).toHaveLength(0);
    // Without a floor the same Records open both loops (the other tests); the floor is the only difference.
  });

  it("stops at the soft deadline without committing a half-scanned page", async () => {
    const fake = shopifyFake({
      records: () => [PLAIN, CANCELLED, INVOICE_PAID],
    });
    const result = await execute(context(fake.invoke, { soft_deadline_ms: 0 }));
    expect(result).toMatchObject({
      soft_deadline_hit: true,
      after_scan_sequence: 0,
      loops_touched: 0,
    });
  });
});
