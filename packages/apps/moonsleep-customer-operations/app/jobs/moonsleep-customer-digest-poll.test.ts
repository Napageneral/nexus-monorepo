import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import execute from "./index.js";

const ACTOR = `entity_observed_${"b".repeat(40)}`;

function digestFake(focus = "cohorts") {
  const attachments = new Map<
    string,
    { id: string; revision: number; values: Record<string, unknown> }
  >();
  const idempotency = new Map<string, string>();
  let answer: Record<string, unknown> = {};
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "graph.configurations.register":
        return { replayed: true };
      case "facets.definitions.get":
        return { definition: { id: params.id } };
      case "facets.attachments.get": {
        const row = attachments.get(String(params.id));
        if (!row) {
          throw new Error("object_not_found");
        }
        return { attachment: row };
      }
      case "facets.attachments.create":
      case "facets.attachments.revise": {
        // The runtime replays an idempotency key only for a byte-identical request; a reused key
        // with a different payload is refused (assertReplay).
        const key = String(params.idempotency_key);
        const payload = JSON.stringify({ method, values: params.values });
        const previous = idempotency.get(key);
        if (previous !== undefined && previous !== payload) {
          throw new Error(`idempotency_conflict: key ${key} reused with a different payload`);
        }
        idempotency.set(key, payload);
        if (method === "facets.attachments.create") {
          const row = {
            id: String(params.id),
            revision: 1,
            values: params.values as Record<string, unknown>,
          };
          attachments.set(String(params.id), row);
          return { attachment: row };
        }
        const row = attachments.get(String(params.id))!;
        row.revision += 1;
        row.values = params.values as Record<string, unknown>;
        return { attachment: row };
      }
      case "moonsleep.customer_operations.inspect":
        expect(params.focus).toBe(focus);
        return answer;
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  return {
    invoke,
    attachments,
    setAnswer(next: Record<string, unknown>) {
      answer = next;
    },
  };
}

function context(invoke: JobScriptContext["invoke"], nowMs: number): JobScriptContext {
  return {
    job: {
      id: "digest",
      name: "moonsleep.customer_operations.cohort_timing_poll_v1",
      description: null,
      config: {
        loop_actor_entity_id: ACTOR,
        input: "cohort_timing",
        focus: "cohorts",
        source: "cohort_timing",
      },
    },
    run: {
      id: `jobrun-digest-${nowMs}`,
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
  } as JobScriptContext;
}

/** The cohort table as /api/customer-order-views/cohorts answers it (shape of 2026-09-17), one cohort. */
const cohorts = (
  shipUntil: string,
  stamp: string,
  extras: {
    orders?: number;
    parcels?: number;
    batchUntil?: string;
    customsLatest?: string;
  } = {},
) => ({
  status: "ok",
  evidence_cutoff: stamp,
  payload: {
    ok: true,
    contract: "moonsleep.customer_cohort_timing.v1",
    generated_at: stamp,
    oldest_computed_at: stamp,
    latest_computed_at: stamp,
    summary: { orders: extras.orders ?? 12, parcels: extras.parcels ?? 13 },
    node_policies: [{ node_id: "borden", policy: { max_open_days: 7 } }],
    freshness: { state: "fresh", read_at: stamp, age_seconds: 4 },
    cohorts: [
      {
        id: "SWRC26009-SHIPMENT-1|borden",
        family: "SWRC26009-SHIPMENT-1",
        label: "PO9 · shipment 1",
        node_id: "borden",
        node_name: "Borden",
        colors: ["sea-glass", "crimson"],
        supply: {
          shipment_id: "SWRC26009-1",
          revision_id: `rev-${stamp}`,
          updated_at: stamp,
          status: "in_transit",
          mode: "ocean",
          vessel: "MSC AURORA",
          voyage: "042E",
          basis: "carrier",
          conditional: false,
          review_status: null,
          // Carrier polls move every hour; they are not a change of timing.
          tracking: [
            {
              carrier_code: "msc",
              tracking_number: "MEDU1234567",
              status_code: "in_transit",
              last_event_at: "2026-09-15T04:00:00Z",
              last_polled_at: stamp,
              last_error: null,
            },
          ],
          stages: {
            port_arrival: {
              window: ["2026-09-24", "2026-09-26"],
              likely_window: ["2026-09-25", "2026-09-25"],
              observed_window: null,
              complete: false,
              confidences: ["medium"],
              missing: 0,
              sources: ["carrier", "vessel_schedule"],
              reviewed_at: stamp,
            },
          },
        },
        ship_window: ["2026-09-30", shipUntil],
        stages: {
          delivered: {
            window: ["2026-10-01", "2026-10-12"],
            earliest: "2026-10-01",
            latest: "2026-10-12",
            likely_window: ["2026-10-02", "2026-10-09"],
            observed_window: null,
            complete: false,
            missing: extras.orders ?? 12,
            confidences: ["unknown", "estimated"],
            sources: ["engine"],
          },
          // One-sided: the producer answers window: null while latest carries the date.
          customs_release: {
            window: null,
            earliest: null,
            latest: extras.customsLatest ?? "2026-10-20",
            likely_window: null,
            missing: 3,
            inferred_complete: false,
          },
        },
        batch_stages: {
          facility_arrival: {
            window: ["2026-09-28", extras.batchUntil ?? "2026-09-29"],
            likely_window: null,
            observed_window: ["2026-09-28", "2026-09-28"],
            inferred_window: ["2026-09-27", "2026-09-29"],
            complete: true,
            inferred_complete: true,
            completed_by: "receiving",
            missing: 0,
            confidences: ["high"],
            sources: ["batch"],
          },
        },
        customer_stages: { label: extras.orders ?? 12 },
        orders: extras.orders ?? 12,
        parcels: extras.parcels ?? 13,
        held: 0,
        timing_groups: [{ parcels: extras.parcels ?? 13, samples: ["#1"] }],
      },
    ],
  },
});

describe("MoonSleep customer digest poll", () => {
  it("records a first sighting, then an event only when the table changes, and survives A → B → A", async () => {
    const fake = digestFake();
    fake.setAnswer(cohorts("2026-10-08", "a"));
    const first = await execute(context(fake.invoke, 1_000));
    expect(first).toMatchObject({
      changed: true,
      input_events: [{ change: "cohort_timing_first_seen", source: "cohort_timing" }],
    });
    // Same timing, more orders in the cohort, fresher projection: not a change.
    fake.setAnswer(cohorts("2026-10-08", "b", { orders: 30, parcels: 31 }));
    const same = await execute(context(fake.invoke, 2_000));
    expect(same).toMatchObject({ changed: false, input_events: [] });
    fake.setAnswer(cohorts("2026-10-09", "c"));
    const changed = await execute(context(fake.invoke, 3_000));
    expect(changed).toMatchObject({
      changed: true,
      input_events: [
        {
          change: "cohort_timing_changed",
          summary: expect.stringContaining(
            '$.cohorts.SWRC26009-SHIPMENT-1|borden.ship_window: "2026-09-30..2026-10-08" → "2026-09-30..2026-10-09"',
          ),
        },
      ],
    });
    // Back to the first window: a new transition, never a replay of the first write.
    fake.setAnswer(cohorts("2026-10-08", "d"));
    const back = await execute(context(fake.invoke, 4_000));
    expect(back).toMatchObject({
      changed: true,
      input_events: [{ change: "cohort_timing_changed" }],
    });
    expect(fake.attachments.get(`${ACTOR}:input_cursor:cohort_timing`)?.revision).toBe(3);
  });
});

it("binds the other digest definition to node counts, including its own replay cursor", async () => {
  const fake = digestFake("node_counts");
  fake.setAnswer({ status: "ok", payload: { nodes: [{ name: "test", count: 5 }] } });
  const ctx = context(fake.invoke, 1_000);
  ctx.job.name = "moonsleep.customer_operations.node_counts_poll_v1";
  await expect(execute(ctx)).rejects.toThrow(/do not match/);
  ctx.job.config = { loop_actor_entity_id: ACTOR };
  await expect(execute(ctx)).rejects.toThrow(/input and focus/);
  Object.assign(ctx.job.config, {input: "node_counts", focus: "node_counts", source: "node_counts"});
  await expect(execute(ctx)).resolves.toMatchObject({
    changed: true,
    input_events: [{ source: "node_counts", change: "node_counts_first_seen" }],
  });
  await expect(execute(ctx)).resolves.toMatchObject({ changed: false, input_events: [] });
});
