import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import execute from "./index.js";

const LOOP = `loop_${"a".repeat(40)}`;
const ACTOR = `entity_observed_${"b".repeat(40)}`;

function stateValues(orderRefs: string[]) {
  return {
    counterparty_class: "customer",
    counterparty_email: "jane@example.com",
    counterparty_entity_id: "entity_observed_customer",
    subject: "Order #23202",
    ball: "us",
    state: "open",
    opened_at: 1,
    last_event_at: 1,
    last_event_record_id: `record_${"c".repeat(64)}`,
    inbound_count: 1,
    outbound_count: 0,
    mailboxes_json: "[]",
    thread_ids_json: "[]",
    event_record_ids_json: "[]",
    order_refs_json: JSON.stringify(orderRefs),
    hold_refs_json: "[]",
    policy_version: "2026-09-15.1",
  };
}

function fakeRuntime(options: {
  orderAnswers: Record<string, unknown>[];
  failOrder?: string;
  loops?: Array<{ id: string; orders: string[] }>;
  /** The first revise of this attachment id answers with a revision conflict. */
  conflictOnceFor?: string;
  /** Extra loop-state values (the case's triage, ball, last investigation). */
  stateExtra?: Record<string, unknown>;
  /** The last investigation wrote no reply. */
  noDraft?: boolean;
  beforeLastPage?: number;
  fullPages?: boolean;
  repeatCursor?: boolean;
  /** The last investigation's draft, when not the default Tyler-signed one. */
  draft?: string;
}) {
  let conflictOnce = options.conflictOnceFor ?? null;
  const attachments = new Map<
    string,
    { id: string; revision: number; values: Record<string, unknown> }
  >();
  const present = (row: { id: string; revision: number; values: Record<string, unknown> }) => ({
    ...row,
    subject_id: row.id.slice(0, -6),
    subject_class: "nex.loop",
    facet_definition_id: "moonsleep.customer_operations.loop_state",
    definition_version: 1,
    domain_scope: "moonsleep.customer_operations",
    attachment_slot: "state",
    lifecycle_state: "active",
  });
  for (const loop of options.loops ?? [{ id: LOOP, orders: ["#23202"] }]) {
    attachments.set(`${loop.id}:state`, {
      id: `${loop.id}:state`,
      revision: 2,
      values: { ...stateValues(loop.orders), ...options.stateExtra },
    });
  }
  const inspected: string[] = [];
  let orderCalls = 0;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    switch (method) {
      case "graph.configurations.register":
        return { replayed: true };
      case "facets.definitions.get":
        return { definition: { id: params.id } };
      case "facets.attachments.list": {
        const page = Number(params.cursor ?? 0);
        const pageCount = options.beforeLastPage ?? 0;
        const filler = options.fullPages
          ? Array.from({ length: page < pageCount ? 200 : 176 }, (_, i) => {
              const loop = `loop_${String(page * 200 + i).padStart(40, "0")}`;
              return {
                id: `${loop}:state`,
                subject_class: "nex.loop",
                subject_id: loop,
                facet_definition_id: "moonsleep.customer_operations.loop_state",
                definition_version: 1,
                domain_scope: "moonsleep.customer_operations",
                attachment_slot: "state",
                lifecycle_state: "active",
                revision: 1,
                values: stateValues([]),
              };
            })
          : [];
        if (page < pageCount) {
          return { items: filler, next_cursor: String(options.repeatCursor ? 1 : page + 1) };
        }
        expect(params).toMatchObject({
          facet_definition_id: "moonsleep.customer_operations.loop_state",
          lifecycle_state: "active",
        });
        return {
          items: [
            ...filler,
            ...[...attachments.values()].filter((row) => row.id.endsWith(":state")).map(present),
          ],
          next_cursor: null,
        };
      }
      case "facets.attachments.get": {
        const row = attachments.get(String(params.id));
        if (!row) {
          throw new Error(`object_not_found: Facet Attachment ${String(params.id)} not found`);
        }
        return { attachment: row.id.endsWith(":state") ? present(row) : row };
      }
      case "facets.attachments.create": {
        const row = {
          id: String(params.id),
          revision: 1,
          values: params.values as Record<string, unknown>,
        };
        attachments.set(String(params.id), row);
        return { attachment: row };
      }
      case "facets.attachments.revise": {
        if (conflictOnce && params.id === conflictOnce) {
          conflictOnce = null;
          throw new Error("revision_conflict: expected_revision is stale");
        }
        const row = attachments.get(String(params.id))!;
        row.revision += 1;
        row.values = params.values as Record<string, unknown>;
        return { attachment: row };
      }
      case "moonsleep.customer_operations.inspect": {
        inspected.push(String(params.order_id));
        if (params.order_id === options.failOrder) {
          throw new Error("timed out");
        }
        const answer = options.orderAnswers[Math.min(orderCalls, options.orderAnswers.length - 1)];
        orderCalls += 1;
        return answer;
      }
      case "jobs.runs.get":
        return {
          run: {
            id: params.id,
            output_json: JSON.stringify({
              evidence_cutoff: new Date(600).toISOString(),
              proposal: {
                envelope: {
                  proposed_response: {
                    send: false,
                    draft: options.noDraft
                      ? ""
                      : (options.draft ?? "Hi Jane,\n\nYour pillow shipped.\n\nBest,\nTyler"),
                  },
                },
              },
            }),
            input_json: JSON.stringify({
              logical_message_id: "logical_email_1",
              customer_entity_id: "entity_observed_customer",
              situation: {
                logical_message_id: "logical_email_1",
                communication_stream_id: "email_stream_1",
                customer: { entity_id: "entity_observed_customer" },
                counterparty_class: "customer",
                loop_id: LOOP,
                loop_evidence: {
                  record_id: "record_1",
                  occurred_at: 500,
                  mailbox: "tyler@moonsleep.co",
                },
              },
            }),
          },
        };
      case "jobs.invoke":
        return { run: { id: "jobrun_situation_redraft" }, replayed: false };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  return { invoke, calls, attachments, inspected };
}

function watchOrders(runtime: ReturnType<typeof fakeRuntime>) {
  return JSON.parse(String(runtime.attachments.get(`${LOOP}:watch`)?.values.orders_json));
}

function context(
  invoke: JobScriptContext["invoke"],
  nowMs: number,
  config: Record<string, unknown> = {},
): JobScriptContext {
  return {
    job: {
      id: "watch",
      name: "moonsleep.customer_operations.watch_open_loops_v1",
      description: null,
      config: {
        agent_entity_id: "agent-uuid",
        loop_actor_entity_id: ACTOR,
        ...config,
      },
    },
    run: {
      id: `jobrun-watch-${nowMs}`,
      trigger_source: "schedule",
      created_at: new Date(nowMs).toISOString(),
    },
    execution: {} as JobScriptContext["execution"],
    abortSignal: new AbortController().signal,
    input: {},
    invoke,
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: new Date(nowMs),
  };
}

const orderAnswer = (labelled: boolean, scanned: boolean, hold: string) => ({
  focus: "order",
  status: "ok",
  order: { order_id: "o1", status: "open" },
  units: [
    {
      owed_item_id: "owed-1",
      hold_status: hold,
      expected: { likely: "2026-09-20" },
    },
  ],
  shipments: [
    {
      customer_shipment_id: "cs-1",
      status: "ready",
      package: {
        status: "packed",
        labelled,
        active_label_count: labelled ? 1 : 0,
        carrier_scanned: scanned,
        latest_tracking_at: null,
        labels: labelled
          ? [
              {
                tracking_number: "1Z1",
                carrier: "UPS",
                carrier_phase: scanned ? "in_transit" : "label_created",
                carrier_picked_up: scanned,
              },
            ]
          : [],
      },
    },
  ],
});

describe("MoonSleep customer open-loop watch", () => {
  it("reaches an order past page 50 and still respects an explicit discovery budget", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(false, false, "released")],
      beforeLastPage: 72,
      fullPages: true,
    });
    const limited = await execute(
      context(runtime.invoke, 1_000, { max_pages: 50 }),
    );
    expect(limited).toMatchObject({ discovery_truncated: true, loops_listed: 10000, inspects: 0 });
    const full = await execute(context(runtime.invoke, 2_000));
    expect(full).toMatchObject({ discovery_truncated: false, loops_listed: 14577, inspects: 1 });
    expect(runtime.inspected).toEqual(["#23202"]);
  });

  it("rejects a repeated continuation before inspecting any orders", async () => {
    const runtime = fakeRuntime({ orderAnswers: [], beforeLastPage: 3, repeatCursor: true });
    await expect(execute(context(runtime.invoke, 1_000))).rejects.toThrow(
      /cursor/i,
    );
    expect(runtime.inspected).toEqual([]);
  });

  it("keeps both wakes when the middle checkpoint committed but its reply is missing", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [false, true, true, false].map((printed) =>
        orderAnswer(printed, false, "released"),
      ),
    });
    const invoke = async (method: string, params: Record<string, unknown>) => {
      const result = await runtime.invoke(method, params);
      return method === "facets.attachments.revise" && params.id === `${LOOP}:watch` ? {} : result;
    };
    const changes = [];
    for (const now of [1_000, 2_000, 3_000, 4_000]) {
      const result = await execute(context(mockInvoke(invoke), now));
      changes.push(result.changes);
    }
    expect(changes).toEqual([0, 1, 0, 1]);
    expect(runtime.attachments.get(`${LOOP}:watch`)?.values.changes_count).toBe(2);
  });

  it("records a first sighting, then only real changes, on the loop's watch facet", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [
        orderAnswer(false, false, "released"),
        orderAnswer(true, false, "released"),
        orderAnswer(true, false, "released"),
      ],
    });
    const first = await execute(
      context(runtime.invoke, 1_000),
    );
    expect(first).toMatchObject({
      ok: true,
      loops_listed: 1,
      loops_open: 1,
      loops_with_orders: 1,
      loops_checked: 1,
      inspects: 1,
      changes: 0,
      input_events: [
        {
          source: "fulfillment",
          change: "order_first_seen",
          loop_id: LOOP,
          order_reference: "#23202",
          wake: false,
        },
      ],
    });
    expect(runtime.attachments.get(`${LOOP}:watch`)?.values).toMatchObject({
      changes_count: 0,
    });

    const second = await execute(
      context(runtime.invoke, 2_000),
    );
    expect(second).toMatchObject({
      changes: 1,
      input_events: [
        {
          change: "label_printed",
          wake: true,
          summary: expect.stringContaining("labelled 1"),
        },
      ],
    });
    expect(runtime.attachments.get(`${LOOP}:watch`)?.values).toMatchObject({
      changes_count: 1,
      last_change_kind: "label_printed",
      last_change_at: 2_000,
    });

    const third = await execute(
      context(runtime.invoke, 3_000),
    );
    expect(third).toMatchObject({ changes: 0, input_events: [] });
    expect(runtime.attachments.get(`${LOOP}:watch`)?.revision).toBe(2);
  });

  it.each([
    { max_inspects: 1, max_orders_per_loop: 3 },
    { max_inspects: 3, max_orders_per_loop: 1 },
  ])("keeps rotating unchanged orders with limits %o", async (config) => {
    const orders = ["#1", "#2", "#3"];
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released")],
      loops: [{ id: LOOP, orders }],
    });
    for (let run = 1; run <= 6; run++) {
      const result = await execute(context(runtime.invoke, run * 1_000, config));
      expect(result).toMatchObject({ inspects: 1, changes: 0, errors: [] });
      if (run > orders.length) {
        expect(result.input_events).toEqual([]);
      }
    }
    expect(runtime.inspected).toEqual([...orders, ...orders]);
  });

  it("rotates a persistently failing order without waking the case or starving siblings", async () => {
    const orders = ["A", "B", "C"];
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders }],
      orderAnswers: [orderAnswer(true, false, "released")],
      failOrder: "A",
      stateExtra: openCase,
    });
    const config = { max_inspects: 1, situation_job_id: "jobdef_situation" };
    for (let run = 1; run <= 6; run++) {
      const result = await execute(context(runtime.invoke, run * 1_000, config));
      expect(result).toMatchObject({ inspects: 1, changes: 0, redrafts: [] });
      if (run === 1 || run === 4) {
        expect(result.errors).toEqual([`${LOOP} A: inspect timed out`]);
        expect(result.input_events).toEqual([]);
        expect(watchOrders(runtime).A).toEqual({ attempted_at: run * 1_000 });
      } else {
        expect(result.errors).toEqual([]);
      }
    }
    expect(runtime.inspected).toEqual([...orders, ...orders]);
    expect(runtime.attachments.get(`${LOOP}:state`)?.values.hold_refs_json).toBe("[]");
    expect(runtime.calls.some(({ method }) => method === "jobs.invoke")).toBe(false);
  });

  it.each([false, true])("compares recovery with the last good snapshot (label added: %s)", async (labelled) => {
    const good = orderAnswer(false, false, "released");
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders: ["A", "B"] }],
      orderAnswers: [good, good, { status: "unavailable" }, good, orderAnswer(labelled, false, "released")],
    });
    const run = (now: number) => execute(context(runtime.invoke, now, { max_inspects: 1 }));
    await run(1_000);
    const original = watchOrders(runtime).A;
    await run(2_000);
    expect(await run(3_000)).toMatchObject({
      errors: [`${LOOP} A: inspect unavailable`],
      changes: 0,
      input_events: [],
    });
    expect(watchOrders(runtime).A).toEqual({ ...original, attempted_at: 3_000 });
    await run(4_000);
    const recovery = await run(5_000);
    expect(runtime.inspected).toEqual(["A", "B", "A", "B", "A"]);
    expect(recovery).toMatchObject({
      errors: [],
      changes: labelled ? 1 : 0,
      input_events: labelled ? [{ change: "label_printed", order_reference: "A" }] : [],
    });
    const recovered = watchOrders(runtime).A;
    expect(recovered.seen_at).toBe(5_000);
    expect(recovered).not.toHaveProperty("attempted_at");
    expect(recovered.digest === original.digest).toBe(!labelled);
  });

  it("retries a failed inspection's checkpoint once and treats recovery as a first sighting", async () => {
    const good = orderAnswer(true, false, "released");
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders: ["A", "B"] }],
      orderAnswers: [good, { status: "unavailable" }, good, good],
      conflictOnceFor: `${LOOP}:watch`,
    });
    const run = (now: number) => execute(context(runtime.invoke, now, { max_inspects: 1 }));
    await run(1_000);
    const failure = await run(2_000);
    expect(failure).toMatchObject({
      errors: [`${LOOP} B: inspect unavailable`],
      changes: 0,
      input_events: [],
    });
    const watchCalls = runtime.calls.filter(({ params }) => params.id === `${LOOP}:watch`);
    expect(watchCalls.slice(-3).map(({ method }) => method)).toEqual([
      "facets.attachments.revise",
      "facets.attachments.get",
      "facets.attachments.revise",
    ]);
    expect(watchOrders(runtime).B).toEqual({ attempted_at: 2_000 });
    await run(3_000);
    expect(await run(4_000)).toMatchObject({
      errors: [],
      changes: 0,
      input_events: [{ change: "order_first_seen", order_reference: "B", wake: false }],
    });
    expect(runtime.inspected).toEqual(["A", "B", "A", "B"]);
    expect(watchOrders(runtime).B).toEqual({
      digest: expect.any(String),
      slice: expect.any(Object),
      seen_at: 4_000,
    });
  });

  it.each([
    { seen_at: 4_000, attempted_at: 1_500 },
    { seen_at: 1_000, attempted_at: 4_000 },
  ])("discards both stale results on conflict with newer progress %o", async (progress) => {
    const labelled = orderAnswer(true, false, "released");
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders: ["A", "B", "C"] }],
      orderAnswers: [
        labelled, labelled, labelled,
        orderAnswer(false, false, "held"), { status: "unavailable" },
        labelled,
      ],
      stateExtra: openCase,
    });
    await execute(context(runtime.invoke, 1_000));
    const watch = runtime.attachments.get(`${LOOP}:watch`)!;
    const original = watchOrders(runtime);
    const concurrent = {
      A: { ...original.A, ...progress },
      B: { ...original.B, ...progress },
      C: { ...original.C, seen_at: 3_000 },
    };
    const invoke = mockInvoke(async (method, params) => {
      if (method === "facets.attachments.revise" && params.id === watch.id && watch.revision === 1) {
        watch.revision++;
        watch.values = {
          ...watch.values,
          orders_json: JSON.stringify(concurrent),
          checked_at: 4_000,
          last_change_at: 3_000,
          last_change_kind: "label_printed",
          changes_count: 1,
        };
        throw new Error("revision_conflict");
      }
      return runtime.invoke(method, params);
    });
    const config = { situation_job_id: "jobdef_situation" };
    const result = await execute(context(invoke, 2_000, { ...config, max_inspects: 2 }));
    expect(result).toMatchObject({
      inspects: 2, changes: 0, input_events: [], redrafts: [],
      errors: [`${LOOP} B: inspect unavailable`],
    });
    expect(watch.revision).toBe(2);
    expect(watchOrders(runtime)).toEqual(concurrent);
    expect(runtime.attachments.get(`${LOOP}:state`)?.revision).toBe(2);
    expect(runtime.inspected).toEqual(["A", "B", "C", "A", "B"]);

    // C is older than the maximum timestamp on either sibling, so it goes first.
    await execute(context(runtime.invoke, 5_000, { ...config, max_inspects: 1 }));
    expect(runtime.inspected.at(-1)).toBe("C");
    expect(await execute(context(runtime.invoke, 6_000, config))).toMatchObject({
      changes: 0, input_events: [], redrafts: [], errors: [],
    });
    expect(watchOrders(runtime).A).toEqual({ ...original.A, seen_at: 6_000 });
    expect(watchOrders(runtime).B).toEqual({ ...original.B, seen_at: 6_000 });
    expect(runtime.calls.some(({ method }) => method === "jobs.invoke")).toBe(false);
  });

  it("advances eligible siblings without replacing the loop's newer change or trusting a primitive", async () => {
    const good = orderAnswer(false, false, "released");
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders: ["A", "B", "C"] }],
      orderAnswers: [good, good, good, good, orderAnswer(true, false, "released"), good],
    });
    await execute(context(runtime.invoke, 1_000));
    const watch = runtime.attachments.get(`${LOOP}:watch`)!;
    const original = watchOrders(runtime);
    const newer = { ...original.A, seen_at: 4_000 };
    watch.values = {
      ...watch.values,
      orders_json: JSON.stringify({ A: newer, B: original.B, C: 42 }),
      checked_at: 4_000,
      last_change_at: 3_000,
      last_change_kind: "carrier_picked_up",
      changes_count: 1,
    };
    expect(await execute(context(runtime.invoke, 2_000))).toMatchObject({
      changes: 1,
      input_events: [
        { order_reference: "C", change: "order_first_seen" },
        { order_reference: "B", change: "label_printed" },
      ],
    });
    expect(watchOrders(runtime)).toMatchObject({ A: newer, B: { seen_at: 2_000 }, C: { seen_at: 2_000 } });
    expect(watch.values).toMatchObject({
      checked_at: 4_000, last_change_at: 3_000, last_change_kind: "carrier_picked_up", changes_count: 2,
    });
  });

  it("does not publish a stale diff when every revision conflicts", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released"), orderAnswer(false, false, "held")],
      stateExtra: openCase,
    });
    await execute(context(runtime.invoke, 1_000));
    const invoke = mockInvoke(async (method, params) => {
      if (method === "facets.attachments.revise" && params.id === `${LOOP}:watch`) {
        throw new Error("revision_conflict");
      }
      return runtime.invoke(method, params);
    });
    expect(await execute(context(invoke, 2_000, { situation_job_id: "jobdef_situation" }))).toMatchObject({
      changes: 0, input_events: [], redrafts: [], errors: [`${LOOP}: watch write revision_conflict`],
    });
    expect(runtime.inspected).toEqual(["#23202", "#23202"]);
    expect(runtime.attachments.get(`${LOOP}:state`)?.revision).toBe(2);
  });

  it("skips unchanged watch writes when every order fits the inspection budget", async () => {
    const orders = ["#1", "#2"];
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released")],
      loops: [{ id: LOOP, orders }],
    });
    const config = { max_inspects: 2, max_orders_per_loop: 3 };
    await execute(context(runtime.invoke, 1_000, config));
    await execute(context(runtime.invoke, 2_000, config));
    expect(runtime.inspected).toEqual([...orders, ...orders]);
    expect(runtime.attachments.get(`${LOOP}:watch`)?.revision).toBe(1);
  });

  it.each([
    { config: {}, expected: 150 },
    { config: { max_inspects: 12 }, expected: 12 },
  ])("respects an inspection budget of $expected", async ({ config, expected }) => {
    const orders = Array.from({ length: 205 }, (_, i) => `#${i + 1}`);
    const runtime = fakeRuntime({
      loops: [{ id: LOOP, orders }],
      orderAnswers: [orderAnswer(false, false, "released")],
    });
    const result = await execute(
      context(runtime.invoke, 1_000, { max_orders_per_loop: orders.length, ...config }),
    );
    expect(result).toMatchObject({ inspects: expected, input_events_truncated: false });
    expect(runtime.inspected).toEqual(orders.slice(0, expected));
  });

  it.each([205, 1])(
    "delivers 205 changes exactly once across %i loop(s) without checkpointing deferred orders",
    async (loopCount) => {
      const orders = Array.from({ length: 205 }, (_, i) => `#${i + 1}`);
      const single = loopCount === 1;
      const loops = single
        ? [{ id: LOOP, orders }]
        : orders.map((order, i) => ({ id: `loop_${String(i).padStart(40, "0")}`, orders: [order] }));
      const runtime = fakeRuntime({
        loops,
        orderAnswers: [
          ...Array(orders.length).fill(orderAnswer(false, false, "released")),
          orderAnswer(true, false, "released"),
        ],
      });
      const run = (now: number, max_inspects = 500) =>
        execute(context(runtime.invoke, now, { max_inspects, max_orders_per_loop: 500 }));
      const initial = orders.slice(0, 199);
      const deferred = orders.slice(199);
      const revisited = initial.slice(0, 199 - deferred.length);
      const deferredSnapshots = () =>
        deferred.map((order, i) => {
          const loop = single ? loops[0] : loops[initial.length + i];
          const watch = runtime.attachments.get(`${loop.id}:watch`);
          return watch && JSON.parse(String(watch.values.orders_json))[order];
        });

      // Establish the unlabelled baseline in two passes, without revisiting any order.
      expect(await run(1_000)).toMatchObject({ inspects: 199, input_events_truncated: false });
      expect(deferredSnapshots()).toEqual(deferred.map(() => undefined));
      expect(await run(2_000, 6)).toMatchObject({ inspects: 6, input_events_truncated: false });
      expect(runtime.inspected).toEqual(orders);
      const before = deferredSnapshots();
      expect(before).toMatchObject(deferred.map(() => ({ seen_at: 2_000 })));

      const first = await run(3_000);
      expect(first).toMatchObject({
        inspects: 199,
        changes: 199,
        rotation_after_loop_id: single ? null : loops[initial.length - 1].id,
        input_events_truncated: false,
        errors: [],
      });
      expect(runtime.inspected.slice(orders.length)).toEqual(initial);
      expect(deferredSnapshots()).toEqual(before);

      const second = await run(4_000);
      expect(second).toMatchObject({
        inspects: 199,
        changes: 6,
        rotation_after_loop_id: single ? null : loops[revisited.length - 1].id,
        input_events_truncated: false,
        errors: [],
      });
      expect(runtime.inspected.slice(-199)).toEqual([...deferred, ...revisited]);
      expect(deferredSnapshots()).toMatchObject(deferred.map(() => ({ seen_at: 4_000 })));
      const wake = (order_reference: string) => ({
        order_reference, change: "label_printed", wake: true,
      });
      expect(first.input_events).toMatchObject(initial.map(wake));
      expect(second.input_events).toMatchObject(deferred.map(wake));
      expect(await run(5_000)).toMatchObject({
        inspects: 199, changes: 0, input_events: [], input_events_truncated: false, errors: [],
      });
    },
  );

  it("defers a later loop when only part of its batch fits", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released")],
      loops: [
        { id: LOOP, orders: ["#1"] },
        { id: `loop_${"b".repeat(40)}`, orders: ["#2", "#3"] },
      ],
    });
    const config = { max_inspects: 2, max_orders_per_loop: 3 };
    const first = await execute(context(runtime.invoke, 1_000, config));
    expect(first).toMatchObject({
      inspects: 1,
      inspect_budget_exhausted: true,
      rotation_after_loop_id: LOOP,
    });
    await execute(context(runtime.invoke, 2_000, config));
    expect(runtime.inspected).toEqual(["#1", "#2", "#3"]);
  });

  it("rotates through the loops across runs when a run's budget ends early", async () => {
    const LOOP_A = `loop_${"a".repeat(40)}`;
    const LOOP_B = `loop_${"b".repeat(40)}`;
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released")],
      loops: [
        { id: LOOP_A, orders: ["#1"] },
        { id: LOOP_B, orders: ["#2"] },
      ],
    });
    const first = await execute(
      context(runtime.invoke, 1_000, { max_inspects: 1 }),
    );
    expect(first).toMatchObject({
      loops_with_orders: 2,
      inspects: 1,
      inspect_budget_exhausted: true,
      rotation_after_loop_id: LOOP_A,
    });
    const second = await execute(
      context(runtime.invoke, 2_000, { max_inspects: 1 }),
    );
    expect(second).toMatchObject({ rotation_after_loop_id: LOOP_B });
    await execute(
      context(runtime.invoke, 3_000, { max_inspects: 1 }),
    );
    expect(runtime.inspected).toEqual(["#1", "#2", "#1"]);
    expect(
      runtime.attachments.get(`${ACTOR}:input_cursor:fulfillment_watch`)
        ?.values,
    ).toMatchObject({ cursor_json: JSON.stringify({ after_loop_id: LOOP_A }) });
  });

  it("puts a new hold on the loop's state and marks the event as one that wakes the agent", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [
        orderAnswer(true, false, "released"),
        orderAnswer(true, false, "held"),
      ],
    });
    await execute(context(runtime.invoke, 1_000));
    const result = await execute(
      context(runtime.invoke, 2_000),
    );
    expect(result).toMatchObject({
      changes: 1,
      input_events: [{ change: "hold_placed", wake: true }],
    });
    expect(runtime.attachments.get(`${LOOP}:state`)?.values).toMatchObject({
      hold_refs_json: JSON.stringify(["owed-1"]),
    });
  });

  // CS-OP-4 (Tyler 2026-09-23): 2026-09-22 drafts still said "awaiting pickup" hours after UPS scanned the boxes.
  const openCase = { last_triage: "where_is_my_order", last_investigation_run_id: "jobrun_investigation_1", last_inbound_at: 500 };

  it("re-drafts an open customer case when its order moves, through the Situation job, once per window", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released"), orderAnswer(true, true, "released")],
      stateExtra: openCase,
    });
    await execute(context(runtime.invoke, 1_000, { situation_job_id: "jobdef_situation" }));
    const result = await execute(context(runtime.invoke, 2_000, { situation_job_id: "jobdef_situation" }));
    expect(result).toMatchObject({ redrafts: [{ loop_id: LOOP, logical_message_id: "logical_email_1", reason: "order_changed", situation_run_id: "jobrun_situation_redraft" }] });
    const invoked = runtime.calls.filter((call) => call.method === "jobs.invoke");
    expect(invoked).toHaveLength(1);
    expect(invoked[0].params).toMatchObject({
      job_id: "jobdef_situation",
      trigger_source: "moonsleep_order_changed",
      idempotency_key: "moonsleep:customer-situation:redraft:logical_email_1:0",
      input: {
        logical_message_id: "logical_email_1",
        communication_stream_id: "email_stream_1",
        customer_entity_id: "entity_observed_customer",
        loop_id: LOOP,
        loop_evidence: { record_id: "record_1", occurred_at: 500, mailbox: "tyler@moonsleep.co" },
      },
    });
  });

  it("re-drafts a case the autoresponder handed back to the customer: only a send after the draft counts", async () => {
    // 2026-09-23: Liz, Vanessa and Barbara read "ball: them" after "MoonSleep - we've got your message!".
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(true, false, "released"), orderAnswer(true, true, "released")],
      stateExtra: { ...openCase, ball: "them", last_outbound_at: 520 },
    });
    await execute(context(runtime.invoke, 1_000, { situation_job_id: "jobdef_situation" }));
    await execute(context(runtime.invoke, 2_000, { situation_job_id: "jobdef_situation" }));
    expect(runtime.calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(1);
  });

  it("leaves a case alone when we replied after the draft, it is a thank-you, a newer message waits, or no Situation job is configured", async () => {
    for (const [extra, config] of [
      [{ ...openCase, ball: "them", last_outbound_at: 700 }, { situation_job_id: "jobdef_situation" }],
      [{ ...openCase, last_triage: "thanks_or_acknowledgment" }, { situation_job_id: "jobdef_situation" }],
      [{ ...openCase, last_inbound_at: 900 }, { situation_job_id: "jobdef_situation" }],
      [openCase, {}],
    ] as const) {
      const runtime = fakeRuntime({
        orderAnswers: [orderAnswer(true, false, "released"), orderAnswer(true, true, "released")],
        stateExtra: extra,
      });
      await execute(context(runtime.invoke, 1_000, config));
      await execute(context(runtime.invoke, 2_000, config));
      expect(runtime.calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(0);
    }
  });

  // CS-P47 as amended 2026-09-23: Casey's "Adding Tyler to help" hands the conversation to him.
  const handedCase = {
    last_triage: "cancel_request",
    last_investigation_run_id: "jobrun_investigation_1",
    last_inbound_at: 500,
    mailboxes_json: JSON.stringify(["casey@moonsleep.co", "tyler@moonsleep.co"]),
  };
  const caseyDraft = "Hi Jane,\n\nAll set! I've canceled order #23202.\n\nBest,\nCasey";

  it("retains both redraft reasons when the Situation key replays with a payload mismatch", async () => {
    const runtime = fakeRuntime({
      orderAnswers: [orderAnswer(false, false, "released"), orderAnswer(true, false, "released")],
      stateExtra: handedCase,
      draft: caseyDraft,
    });
    await execute(context(runtime.invoke, 1_000));
    const invoke = mockInvoke(async (method, params) => {
      if (method === "jobs.invoke") throw new Error("idempotency_key_payload_mismatch");
      return runtime.invoke(method, params);
    });
    const result = await execute(context(invoke, 2_000, { situation_job_id: "jobdef_situation" }));
    expect(result).toMatchObject({
      errors: [],
      redrafts: [
        { reason: "order_changed", replayed: true },
        { reason: "handoff", replayed: true },
      ],
    });
  });

  it("samples inspection failures separately from watch, redraft and cursor failures", async () => {
    const loops = Array.from({ length: 60 }, (_, i) => ({
      id: `loop_${String(i).padStart(40, "0")}`,
      orders: ["A", "B"],
    }));
    const runtime = fakeRuntime({
      loops,
      orderAnswers: [
        { status: "unavailable", reason: "HTTP 503 server busy\nAuthorization: Bearer private" },
        { status: "unavailable", reason: "ops timeout token=private" },
        { status: "unavailable", reason: 'inspect-order refused: {"body":"private"}' },
        { status: "unavailable", reason: "upstream timeout ".repeat(1_000), body: "private" },
      ],
      stateExtra: handedCase,
      draft: caseyDraft,
    });
    const invoke = mockInvoke(async (method, params) => {
      if (method === "facets.attachments.create") {
        throw new Error(String(params.id).endsWith(":watch") ? "checkpoint failed" : "cursor failed");
      }
      if (method === "jobs.invoke") throw new Error("job failed");
      return runtime.invoke(method, params);
    });
    const result = await execute(context(invoke, 1_000, {
      max_orders_per_loop: 1, situation_job_id: "jobdef_situation",
    }));
    expect(result.inspects).toBe(60);
    const errors = result.errors as string[];
    expect(errors.length).toBeLessThanOrEqual(50);
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("watch write checkpoint failed"),
      expect.stringContaining("handoff redraft job failed"),
      "rotation cursor cursor failed",
      expect.stringContaining("inspect unavailable: HTTP 503 server busy"),
      expect.stringContaining("inspect unavailable: ops timeout"),
      expect.stringContaining("inspect unavailable: upstream timeout"),
      "50 inspection failures omitted",
    ]));
    expect(errors.filter((message) => message.includes(": inspect "))).toHaveLength(10);
    expect(errors.join(" ")).not.toMatch(/private|Bearer|[{}\r\n]/u);
    expect(errors.every((message) => message.length < 250)).toBe(true);
  });

  it("re-drafts a conversation Casey handed to Tyler while its draft is still signed Casey, once per message, order or not", async () => {
    // Waiting on Tyler's call ("tyler") is our side of the ball too.
    const onTylersCall = fakeRuntime({ orderAnswers: [orderAnswer(true, false, "released")], loops: [{ id: LOOP, orders: [] }], stateExtra: { ...handedCase, ball: "tyler" }, draft: caseyDraft });
    await execute(context(onTylersCall.invoke, 1_000, { situation_job_id: "jobdef_situation" }));
    expect(onTylersCall.calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(1);
    const runtime = fakeRuntime({ orderAnswers: [orderAnswer(true, false, "released")], loops: [{ id: LOOP, orders: [] }], stateExtra: handedCase, draft: caseyDraft });
    const result = await execute(context(runtime.invoke, 1_000, { situation_job_id: "jobdef_situation" }));
    expect(result).toMatchObject({ redrafts: [{ loop_id: LOOP, reason: "handoff", situation_run_id: "jobrun_situation_redraft" }] });
    const invoked = runtime.calls.filter((call) => call.method === "jobs.invoke");
    expect(invoked).toHaveLength(1);
    expect(invoked[0].params).toMatchObject({
      job_id: "jobdef_situation",
      trigger_source: "moonsleep_casey_handoff",
      idempotency_key: "moonsleep:customer-situation:handoff:logical_email_1",
      input: { logical_message_id: "logical_email_1", loop_id: LOOP },
    });
  });
});
