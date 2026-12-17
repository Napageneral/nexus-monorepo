import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import execute from "./index.js";
import { moonSleepLoopConfigurationReceiptId } from "./moonsleep-customer-loops-contract.js";

const ACTOR = `entity_observed_${"b".repeat(40)}`;
const BACKFILL = `loop_${"1".repeat(40)}`;
const MAIL = `loop_${"2".repeat(40)}`;

function stateValues(subject: string) {
  return {
    counterparty_class: "customer",
    counterparty_email: "jane@example.com",
    counterparty_entity_id: "entity_observed_customer",
    subject,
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
    order_refs_json: JSON.stringify(["#1"]),
    hold_refs_json: "[]",
    policy_version: "2026-09-15.1",
  };
}

function fake(
  scenario?: "missing" | "before" | "during" | "wrong" | "late" | "empty" | "retry" | "readback",
) {
  const attachments = new Map<
    string,
    { id: string; revision: number; values: Record<string, unknown> }
  >();
  attachments.set(`${BACKFILL}:state`, {
    id: `${BACKFILL}:state`,
    revision: 1,
    values: stateValues("Shopify: order #15146"),
  });
  attachments.set(`${MAIL}:state`, {
    id: `${MAIL}:state`,
    revision: 2,
    values: stateValues("Order #23202"),
  });
  const loops = new Map<string, Record<string, unknown>>([
    [BACKFILL, { id: BACKFILL, revision: 1, lifecycle_state: "open" }],
    [MAIL, { id: MAIL, revision: 1, lifecycle_state: "open" }],
  ]);
  const present = (row: { id: string; revision: number; values: Record<string, unknown> }) => ({
    ...row,
    updated_at: scenario === "during" && row.revision > 1 ? 12_000 : 2_000,
    subject_class: "nex.loop",
    subject_id: row.id.slice(0, -6),
    facet_definition_id: "moonsleep.customer_operations.loop_state",
    definition_version: 1,
    domain_scope: "moonsleep.customer_operations",
    attachment_slot: "state",
    lifecycle_state: "active",
  });
  const transitions: Record<string, unknown>[] = [];
  if (scenario === "retry") {
    // A pre-atomic close stopped between the graph transition and the facet write.
    loops.set(BACKFILL, {
      id: BACKFILL,
      revision: 2,
      lifecycle_state: "closed",
      closed_at: 9000,
      closure_basis: {
        resolution: "withdrawn",
        configuration_receipt_id: moonSleepLoopConfigurationReceiptId(ACTOR),
      },
    });
  }
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "graph.configurations.register":
        return { replayed: true };
      case "facets.definitions.get":
        return { definition: { id: params.id } };
      case "facets.attachments.list":
        if (scenario === "empty") {
          return {};
        }
        if (scenario === "late" && Number(params.cursor ?? 0) < 72) {
          return { items: [], next_cursor: String(Number(params.cursor ?? 0) + 1) };
        }
        return {
          items: [...attachments.values()].map((row) => ({
            ...present(row),
            subject_id: scenario === "wrong" ? MAIL : row.id.slice(0, -6),
          })),
          next_cursor: null,
        };
      case "facets.attachments.get": {
        const row = attachments.get(String(params.id));
        if (!row) {
          throw new Error("object_not_found");
        }
        return { attachment: present(row) };
      }
      case "facets.attachments.revise": {
        const row = attachments.get(String(params.id))!;
        if (row.revision !== params.expected_revision) {
          throw new Error("revision_conflict");
        }
        row.revision += 1;
        row.values = params.values as Record<string, unknown>;
        return { attachment: present(row) };
      }
      case "loops.get":
        if (scenario === "missing") {
          attachments.delete(`${BACKFILL}:state`);
        }
        if (scenario === "before") {
          attachments.get(`${BACKFILL}:state`)!.revision += 1;
        }
        return { loop: loops.get(String(params.id)) };
      case "loops.transition": {
        if (scenario === "during") {
          const row = attachments.get(`${BACKFILL}:state`)!;
          row.revision += 1;
          row.values = { ...row.values, last_event_record_id: "record:new" };
        }
        const row = attachments.get(`${BACKFILL}:state`)!;
        const selected = params.operations_state as Record<string, unknown>;
        if (
          row.revision !== selected.expected_revision ||
          row.values.last_event_record_id !== selected.last_event_record_id
        ) {
          throw new Error("revision_conflict");
        }
        if (scenario !== "readback") {
          row.revision++;
          row.values = { ...row.values, state: "closed" };
        }
        transitions.push(params);
        const loop = loops.get(String(params.id))!;
        loop.lifecycle_state = "closed";
        loop.closed_at = params.closed_at;
        loop.closure_basis = params.closure_basis;
        loop.revision = Number(loop.revision) + 1;
        return { loop };
      }
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  return { invoke, attachments, loops, transitions };
}

function context(
  invoke: JobScriptContext["invoke"],
  input: Record<string, unknown>,
): JobScriptContext {
  return {
    job: {
      id: "close",
      name: "moonsleep.customer_operations.close_loops_v1",
      description: null,
      config: { agent_entity_id: "agent-uuid", loop_actor_entity_id: ACTOR },
    },
    run: {
      id: "jobrun-close-1",
      trigger_source: "manual",
      created_at: new Date(9_000).toISOString(),
    },
    execution: {} as JobScriptContext["execution"],
    abortSignal: new AbortController().signal,
    input,
    invoke,
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: new Date(9_000),
  } as JobScriptContext;
}

describe("MoonSleep customer close-loops job", () => {
  it("dry-runs by default: lists the matches and touches nothing", async () => {
    const f = fake();
    const result = await execute(context(f.invoke, { subject_prefix: "Shopify: order " }));
    expect(result).toMatchObject({
      dry_run: true,
      matched: 1,
      closed: 0,
      matched_loops: [{ loopId: BACKFILL }],
    });
    expect(f.transitions).toHaveLength(0);
    expect(f.loops.get(BACKFILL)?.lifecycle_state).toBe("open");
  });

  it("finds late matches in a dry run without registering a configuration", async () => {
    const f = fake("late");
    expect(await execute(context(f.invoke, { subject_prefix: "Shopify:" }))).toMatchObject({
      matched: 1,
      closed: 0,
      errors: [],
    });
    expect(f.invoke.mock.calls.every(([method]) => method === "facets.attachments.list")).toBe(
      true,
    );
  });

  it.each(["missing", "before", "during", "readback"] as const)(
    "does not count a close when the state changes (%s)",
    async (scenario) => {
      const f = fake(scenario);
      const result = await execute(
        context(f.invoke, { subject_prefix: "Shopify:", dry_run: false }),
      );
      expect(result).toMatchObject({
        ok: false,
        closed: 0,
        closed_loop_ids: [],
        errors: [expect.any(String)],
      });
      if (scenario === "missing" || scenario === "before") {
        expect(f.transitions).toHaveLength(0);
      } else if (scenario === "during") {
        expect(f.loops.get(BACKFILL)?.lifecycle_state).toBe("open");
        const again = await execute(
          context(f.invoke, { subject_prefix: "Shopify:", dry_run: false }),
        );
        expect(again).toMatchObject({ ok: false, closed: 0, errors: [expect.any(String)] });
        expect(f.attachments.get(`${BACKFILL}:state`)?.values).toMatchObject({
          state: "open",
          last_event_record_id: "record:new",
        });
      }
    },
  );

  it.each(["wrong", "empty"] as const)(
    "rejects malformed or crossed list responses (%s)",
    async (scenario) => {
      const f = fake(scenario);
      await expect(
        execute(context(f.invoke, { subject_prefix: "Shopify:", dry_run: false })),
      ).rejects.toThrow(/loop/i);
      expect(f.transitions).toHaveLength(0);
    },
  );

  it("repairs only the unchanged state after our own interrupted transition", async () => {
    const f = fake("retry");
    const retryClose = () =>
      execute(context(f.invoke, { subject_prefix: "Shopify:", dry_run: false }));
    expect(await retryClose()).toMatchObject({ ok: true, closed: 1, errors: [] });
    expect(await retryClose()).toMatchObject({ matched: 0, closed: 0, errors: [] });
    expect(f.transitions).toHaveLength(0);
    expect(f.attachments.get(`${BACKFILL}:state`)?.revision).toBe(2);
  });

  it("does not replace a zero requested maximum with the default batch size", async () => {
    const f = fake();
    await expect(
      execute(context(f.invoke, { subject_prefix: "Shopify:", dry_run: false, max_loops: 0 })),
    ).rejects.toThrow(/max_loops/);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("closes only the matching loops on the graph and marks their state closed", async () => {
    const f = fake();
    const result = await execute(
      context(f.invoke, { subject_prefix: "Shopify: order ", dry_run: false }),
    );
    expect(result).toMatchObject({
      dry_run: false,
      matched: 1,
      closed: 1,
      closed_loop_ids: [BACKFILL],
      errors: [],
    });
    expect(f.transitions).toHaveLength(1);
    expect(f.invoke.mock.calls.some(([method]) => method === "facets.attachments.revise")).toBe(
      false,
    );
    expect(f.transitions[0]).toMatchObject({
      operations_state: { expected_revision: 1, last_event_record_id: `record_${"c".repeat(64)}` },
      id: BACKFILL,
      expected_revision: 1,
      target_state: "closed",
      closure_basis: { resolution: "withdrawn", observation_id: null },
    });
    expect(f.loops.get(BACKFILL)?.lifecycle_state).toBe("closed");
    expect(f.loops.get(MAIL)?.lifecycle_state).toBe("open");
    expect(f.attachments.get(`${BACKFILL}:state`)?.values).toMatchObject({
      state: "closed",
    });
    expect(f.attachments.get(`${MAIL}:state`)?.values).toMatchObject({
      state: "open",
    });
  });
});
