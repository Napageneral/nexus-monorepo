import { mockInvoke } from "./test-runtime.js";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJsonString } from "./canonical-json.js";
import { writeMoonSleepInputCursor } from "./moonsleep-customer-input-cursor.js";
import {
  MOONSLEEP_LOOP_STATE_FACET_ID,
  moonSleepLoopEvidenceKeys,
  moonSleepLoopId,
} from "./moonsleep-customer-loops-contract.js";
import { readMoonSleepLoopState, recordMoonSleepLoopEvent } from "./moonsleep-customer-loops.js";

const AGENT = "entity-agent";
const CUSTOMER = "entity-customer";
const RECORD_1 = `record_${"1".repeat(64)}`;
const RECORD_2 = `record_${"2".repeat(64)}`;
const RECORD_3 = `record_${"3".repeat(64)}`;
const RACER_RECORD = `record_${"9".repeat(64)}`;

type Attachment = {
  id: string;
  revision: number;
  values: Record<string, unknown>;
  lifecycle_state: string;
};

/** A fake runtime: loops, one state facet per loop, the definition, the receipt; all idempotent. */
function fakeRuntime(
  seed: {
    loops?: Record<string, { revision: number }>;
    /** graph.relationships.assert throws this message. */
    assertError?: string;
    /** The first revise is beaten by another writer (revision bumped, a record folded in). */
    reviseRaceOnce?: boolean;
    /** Every revise throws this message. */
    reviseError?: string;
    /** loops.create throws this message instead of creating. */
    createError?: string;
  } = {},
) {
  const loops = new Map(Object.entries(seed.loops ?? {}));
  const attachments = new Map<string, Attachment>();
  const heads = new Map<string, string>();
  const receipts: Record<string, unknown>[] = [];
  let definitionRegistered = false;
  let raced = false;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const invoke = mockInvoke(
    async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      switch (method) {
        case "graph.configurations.register":
          return {
            basis: { basis_type: "governed_configuration" },
            replayed: false,
          };
        case "facets.definitions.get":
          if (!definitionRegistered) {
            throw new Error("facet_definition_version_not_found");
          }
          return {
            definition: {
              id: MOONSLEEP_LOOP_STATE_FACET_ID,
              definition_version: 1,
            },
          };
        case "facets.definitions.create":
          definitionRegistered = true;
          return { definition: { id: params.id }, replayed: false };
        case "memory.evidence.foundation.create": {
          const facts = params.facts as Array<{ idempotencyKey: string }>;
          const factId = `fact_${createHash("sha256")
            .update(facts[0].idempotencyKey, "utf8")
            .digest("hex")}`;
          return {
            episode: {
              episode_id: `episode_${String(params.episode && (params.episode as { idempotencyKey: string }).idempotencyKey).slice(-8)}`,
            },
            facts: [{ item: { fact: { id: factId } }, reused: false }],
            sets: [
              {
                set: { id: `evidence_set_${factId.slice(5, 21)}` },
                reused: false,
              },
            ],
            reused: false,
          };
        }
        case "memory.evidence.observations.head.get": {
          const headId = heads.get(String(params.headKey));
          return {
            item: headId
              ? { head_element_id: headId, head_key: params.headKey }
              : null,
          };
        }
        case "memory.evidence.observations.commit": {
          const current = heads.get(String(params.headKey)) ?? null;
          if (current !== (params.expectedHeadId ?? null)) {
            throw new Error(
              `stale observation head: expected ${String(params.expectedHeadId)}, current ${String(current)}`,
            );
          }
          const observationId = `observation_${createHash("sha256").update(String(params.idempotencyKey), "utf8").digest("hex")}`;
          const receipt = {
            receipt_id: `evidence_commit_receipt_${observationId.slice(12, 40)}`,
            operation_type: "observation_commit",
            head_key: params.headKey,
            prior_head_id: current,
            new_head_id: observationId,
            input_set_id: params.inputSetId,
            profile_id: params.profileId,
          };
          heads.set(String(params.headKey), observationId);
          receipts.push(receipt);
          return {
            item: { observation: { id: observationId }, receipt },
            reused: false,
          };
        }
        case "loops.get": {
          const loop = loops.get(String(params.id));
          if (!loop) {
            throw new Error("object_not_found: loop");
          }
          return {
            loop: {
              id: params.id,
              revision: loop.revision,
              lifecycle_state: "open",
            },
          };
        }
        case "loops.create":
          if (seed.createError) {
            throw new Error(seed.createError);
          }
          loops.set(String(params.id), { revision: 1 });
          return { loop: { id: params.id, revision: 1 }, replayed: false };
        case "graph.relationships.assert":
          if (seed.assertError) {
            throw new Error(seed.assertError);
          }
          return { relationship: { id: "rel" }, replayed: false };
        case "facets.attachments.list": {
          const row = attachments.get(String(params.subject_id));
          return { attachments: row ? [row] : [] };
        }
        case "facets.attachments.get": {
          const row = attachments.get(
            String(params.id).replace(/:state$/u, ""),
          );
          if (!row) {
            throw new Error(
              `object_not_found: Facet Attachment ${String(params.id)} not found`,
            );
          }
          return { attachment: row };
        }
        case "facets.attachments.create": {
          if (attachments.has(String(params.subject_id))) {
            throw new Error(
              "facet_attachment_cardinality_conflict: canonical subject already has an active attachment in this slot",
            );
          }
          const row: Attachment = {
            ...params,
            id: String(params.id),
            revision: 1,
            values: params.values as Record<string, unknown>,
            lifecycle_state: "active",
          };
          attachments.set(String(params.subject_id), row);
          return { attachment: { ...params, ...row }, replayed: false };
        }
        case "facets.attachments.revise": {
          const row = attachments.get(String(params.subject_id));
          if (seed.reviseError) {
            throw new Error(seed.reviseError);
          }
          if (row && seed.reviseRaceOnce && !raced) {
            raced = true;
            row.revision += 1;
            row.values = {
              ...row.values,
              inbound_count: Number(row.values.inbound_count) + 1,
              last_event_record_id: RACER_RECORD,
              event_record_ids_json: JSON.stringify([
                ...JSON.parse(String(row.values.event_record_ids_json)),
                RACER_RECORD,
              ]),
            };
            throw new Error(
              "revision_conflict: expected attachment revision is stale",
            );
          }
          if (!row || row.revision !== params.expected_revision) {
            throw new Error(
              "revision_conflict: expected attachment revision is stale",
            );
          }
          Object.assign(row, params, { revision: row.revision + 1 });
          return { attachment: row, replayed: false };
        }
        default:
          throw new Error(`unexpected method ${method}`);
      }
    },
  );
  return { invoke, calls, loops, attachments, heads, receipts };
}

const inbound = (recordId: string, at: number) => ({
  participantEmail: "Jane@Example.com",
  subject: "Re: Cancel order #12345",
  direction: "inbound" as const,
  counterpartyEntityId: CUSTOMER,
  agentEntityId: AGENT,
  recordId,
  payloadSha256: "e".repeat(64),
  platform: "gmail",
  mailbox: "tyler@moonsleep.co",
  threadId: "thread-a",
  occurredAt: at,
});

const outboundEvent = (recordId: string, at: number) => ({
  ...inbound(recordId, at),
  direction: "outbound" as const,
  mailbox: "tyler@moonsleep.co",
});
const LOOP_ID = moonSleepLoopId({
  participantEmail: "jane@example.com",
  subject: "Cancel order #12345",
});

describe("MoonSleep customer loops open on an accepted Observation", () => {
  it.each(["omitted", "wrong ID", "wrong version", "wrong content", "wrong subject"])(
    "keeps a committed state without claiming an unconfirmed revision (%s)",
    async (fault) => {
      const runtime = fakeRuntime();
      const invoke = async (method: string, params: Record<string, unknown>) => {
        const result = await runtime.invoke(method, params);
        if (method !== "facets.attachments.create" && method !== "facets.attachments.revise") {
          return result;
        }
        const row = runtime.attachments.get(String(params.subject_id))!;
        const attachment = { ...params, ...row };
        if (fault === "omitted") {
          return {};
        }
        if (fault === "wrong ID") {
          attachment.id = "other";
        }
        if (fault === "wrong version") {
          attachment.revision += 1;
        }
        if (fault === "wrong content") {
          attachment.values = { ...row.values, ball: "other" };
        }
        if (fault === "wrong subject") {
          return { attachment: { ...attachment, subject_id: "loop:other" } };
        }
        return { attachment };
      };
      for (const [index, id] of [RECORD_1, RECORD_2].entries()) {
        const result = await recordMoonSleepLoopEvent({ invoke: mockInvoke(invoke) }, inbound(id, 1_000 + index));
        expect(result.state_revision).toBeNull();
        expect(runtime.attachments.get(LOOP_ID)?.revision).toBe(index + 1);
      }
    },
  );

  it("never manufactures a cursor position from a missing create or revise reply", async () => {
    const invoke = mockInvoke(async () => ({}));
    const state = {
      input: "inbox",
      cursor: { sequence: 12 },
      digest: null,
      summary: {},
      updated_at: 100,
      attachment_id: "cursor",
      revision: 5,
    };
    for (const previous of [null, state]) {
      await expect(
        writeMoonSleepInputCursor(invoke, AGENT, state.input, {
          ...state,
          previous,
          updatedAt: 101,
          basis: {
            basis_type: "governed_configuration",
            actor_entity_id: AGENT,
            policy_ref: "policy",
            reason: "cursor",
            configuration_receipt_id: "proof",
            configuration_receipt_sha256: "a".repeat(64),
          },
          idempotencyKey: "test",
        }),
      ).resolves.toBeNull();
    }
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("writes the evidence and commits the Observation before opening the loop", async () => {
    const runtime = fakeRuntime();
    const result = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    expect(result).toMatchObject({
      created: true,
      replayed: false,
      ball: "us",
    });
    const order = runtime.calls.map((call) => call.method);
    expect(order.indexOf("memory.evidence.foundation.create")).toBeLessThan(
      order.indexOf("memory.evidence.observations.commit"),
    );
    expect(order.indexOf("memory.evidence.observations.commit")).toBeLessThan(
      order.indexOf("loops.create"),
    );
    const keys = moonSleepLoopEvidenceKeys(LOOP_ID, RECORD_1);
    const foundation = runtime.calls.find(
      (call) => call.method === "memory.evidence.foundation.create",
    )?.params;
    expect(foundation).toMatchObject({
      episode: {
        idempotencyKey: keys.episode,
        sourceRecordRefs: [
          { recordId: RECORD_1, payloadSha256: "e".repeat(64) },
        ],
      },
      facts: [
        {
          idempotencyKey: keys.fact,
          profileId: "moonsleep.customer_operations.message_fact",
          payload: {
            record_id: RECORD_1,
            direction: "inbound",
            counterparty_email: "jane@example.com",
            counterparty_class: "customer",
            subject: "Re: Cancel order #12345",
            occurred_at: 1_000,
          },
        },
      ],
      sets: [
        {
          idempotencyKey: keys.set,
          members: [{ memberId: keys.factId, position: 0 }],
        },
      ],
    });
    const commit = runtime.calls.find(
      (call) => call.method === "memory.evidence.observations.commit",
    )?.params;
    expect(commit).toMatchObject({
      expectedHeadId: null,
      factDispositions: [
        { factElementId: keys.factId, disposition: "supports" },
      ],
      payload: {
        loop_id: LOOP_ID,
        event: "opened",
        ball: "us",
        record_id: RECORD_1,
      },
      subjectRef: LOOP_ID,
      idempotencyKey: `${LOOP_ID}:observation:${RECORD_1}`,
    });
    const created = runtime.calls.find((call) => call.method === "loops.create")
      ?.params as { basis: Record<string, unknown> };
    const receipt = runtime.receipts[0];
    expect(created.basis).toEqual({
      basis_type: "accepted_observation",
      observation_id: receipt.new_head_id,
      commit_receipt_id: receipt.receipt_id,
      commit_receipt_sha256: createHash("sha256")
        .update(canonicalJsonString(receipt), "utf8")
        .digest("hex"),
    });
  });
});

describe("MoonSleep customer loops fold a record that lost the first-attachment race", () => {
  it("re-reads and revises when another mailbox's copy created the state first", async () => {
    // One email, two mailboxes, two Records: the second intake finds no state, tries to create,
    // and the store answers that the slot is taken. It must fold its record into the winner's state.
    const runtime = fakeRuntime();
    const original = runtime.invoke.getMockImplementation()!;
    let raced = false;
    runtime.invoke.mockImplementation(
      async (method: string, params: Record<string, unknown>) => {
        if (method === "facets.attachments.get" && !raced) {
          // The loser's first read: nothing there yet (get throws not found); the winner lands
          // right after, before the loser's create.
          raced = true;
          let missing: unknown = null;
          try {
            await original(method, params);
          } catch (error) {
            missing = error;
          }
          await original("facets.attachments.create", {
            id: `${LOOP_ID}:state`,
            subject_id: LOOP_ID,
            subject_class: "nex.loop",
            facet_definition_id: MOONSLEEP_LOOP_STATE_FACET_ID,
            definition_version: 1,
            lifecycle_state: "active",
            domain_scope: "moonsleep.customer_operations",
            attachment_slot: "state",
            values: {
              counterparty_class: "customer",
              counterparty_email: "jane@example.com",
              subject: "Cancel order #12345",
              ball: "us",
              state: "open",
              opened_at: 1_000,
              last_event_at: 1_000,
              last_event_record_id: RECORD_2,
              inbound_count: 1,
              outbound_count: 0,
              mailboxes_json: JSON.stringify(["casey@moonsleep.co"]),
              thread_ids_json: JSON.stringify(["thread-b"]),
              event_record_ids_json: JSON.stringify([RECORD_2]),
              order_refs_json: "[]",
              hold_refs_json: "[]",
              policy_version: "2026-09-15.1",
            },
          });
          runtime.loops.set(LOOP_ID, { revision: 1 });
          if (missing) {
            throw missing;
          }
        }
        return await original(method, params);
      },
    );

    const result = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    expect(result).toMatchObject({
      replayed: false,
      ball: "us",
      state_revision: 2,
    });
    expect(await readMoonSleepLoopState(runtime.invoke, LOOP_ID)).toMatchObject(
      {
        inbound_count: 2,
        mailboxes: ["casey@moonsleep.co", "tyler@moonsleep.co"],
        event_record_ids: [RECORD_2, RECORD_1],
      },
    );
  });
});

describe("MoonSleep customer loops report a refused creation", () => {
  it("surfaces the graph's refusal instead of a missing loop", async () => {
    // Production 2026-09-15 03:42Z: "duplicate relationship head in mutation" was swallowed
    // as presence, and the run reported "loop … not found" from the evidence assert.
    const runtime = fakeRuntime({
      createError:
        "facet_attachment_cardinality_conflict: duplicate relationship head in mutation",
    });
    await expect(
      recordMoonSleepLoopEvent(
        { invoke: runtime.invoke },
        inbound(RECORD_1, 1_000),
      ),
    ).rejects.toThrow("loops.create loop_");
    expect(
      runtime.calls.some(
        (call) => call.method === "graph.relationships.assert",
      ),
    ).toBe(false);
  });
});

describe("MoonSleep customer loops (review 2026-09-15)", () => {
  it("repairs a partial write when the opening record is replayed", async () => {
    // The loop exists (loops.create landed) but its state facet never did; loops.create already
    // holds this record's evidence relationship, so the assert answers with a stale revision.
    const runtime = fakeRuntime({
      loops: { [LOOP_ID]: { revision: 1 } },
      assertError: "revision_conflict: relationship assertion revision stale",
    });
    const result = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    expect(result).toMatchObject({
      loop_id: LOOP_ID,
      created: false,
      replayed: false,
      ball: "us",
      state_revision: 1,
    });
    expect(runtime.attachments.get(LOOP_ID)?.values).toMatchObject({
      inbound_count: 1,
      last_event_record_id: RECORD_1,
      event_record_ids_json: JSON.stringify([RECORD_1]),
    });
  });

  it("does not move the ball for a message older than the loop's newest event", async () => {
    const runtime = fakeRuntime();
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      outboundEvent(RECORD_2, 3_000),
    );
    const late = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_3, 2_000),
    );
    expect(late).toMatchObject({ ball: "them", replayed: false });
    expect(await readMoonSleepLoopState(runtime.invoke, LOOP_ID)).toMatchObject(
      {
        ball: "them",
        inbound_count: 2,
        outbound_count: 1,
        last_event_at: 3_000,
        last_event_record_id: RECORD_2,
        last_inbound_at: 2_000,
        waiting_since: null,
        event_record_ids: [RECORD_1, RECORD_2, RECORD_3],
      },
    );
  });

  it("folds the record into fresh state when a concurrent writer moved the facet", async () => {
    const runtime = fakeRuntime({ reviseRaceOnce: true });
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    const result = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_2, 2_000),
    );
    expect(result).toMatchObject({ replayed: false, state_revision: 3 });
    // First event: one read in the write loop. Second event: the replay guard's read before the
    // Observation, the write loop's read, and the re-read after the lost race.
    expect(
      runtime.calls.filter((call) => call.method === "facets.attachments.get"),
    ).toHaveLength(4);
    expect(await readMoonSleepLoopState(runtime.invoke, LOOP_ID)).toMatchObject(
      {
        inbound_count: 3,
        event_record_ids: [RECORD_1, RACER_RECORD, RECORD_2],
        last_event_record_id: RECORD_2,
      },
    );
  });

  it("reports a conflict that survives its retries instead of a false success", async () => {
    const runtime = fakeRuntime({
      reviseError:
        "idempotency_conflict: idempotency key has different semantics",
    });
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    await expect(
      recordMoonSleepLoopEvent(
        { invoke: runtime.invoke },
        inbound(RECORD_2, 2_000),
      ),
    ).rejects.toThrow("lost 3 races");
    expect(await readMoonSleepLoopState(runtime.invoke, LOOP_ID)).toMatchObject(
      {
        inbound_count: 1,
        last_event_record_id: RECORD_1,
      },
    );
  });

  it("detects a replay by the record history after later events", async () => {
    const runtime = fakeRuntime();
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_2, 2_000),
    );
    const replay = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    expect(replay).toMatchObject({ replayed: true, ball: "us" });
    expect(await readMoonSleepLoopState(runtime.invoke, LOOP_ID)).toMatchObject(
      {
        inbound_count: 2,
      },
    );
    expect(
      runtime.calls.filter(
        (call) =>
          call.method === "facets.attachments.revise" ||
          call.method === "facets.attachments.create" ||
          call.method === "graph.relationships.assert",
      ),
    ).toHaveLength(3);
  });
});

describe("MoonSleep customer loops", () => {

  it("flips the ball on our send, attaches evidence, and ignores a replayed record", async () => {
    const runtime = fakeRuntime();
    await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    const outbound = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      {
        ...inbound(RECORD_2, 2_000),
        direction: "outbound",
        mailbox: "tyler@moonsleep.co",
        threadId: "thread-b",
      },
    );
    expect(outbound).toMatchObject({ created: false, ball: "them" });
    const asserted = runtime.calls.filter(
      (call) => call.method === "graph.relationships.assert",
    );
    expect(asserted).toHaveLength(1);
    expect(asserted[0]?.params).toMatchObject({
      subject_class: "nex.loop",
      subject_revision: 1,
      relationship: expect.objectContaining({
        target_id: RECORD_2,
        relationship_slot: "evidence_record",
      }),
    });
    const state = await readMoonSleepLoopState(
      runtime.invoke,
      outbound.loop_id,
    );
    expect(state).toMatchObject({
      ball: "them",
      inbound_count: 1,
      outbound_count: 1,
      thread_ids: ["thread-a", "thread-b"],
      waiting_since: null,
      attachment_revision: 2,
    });
    const before = runtime.calls.length;
    const replay = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      { ...inbound(RECORD_2, 2_000), direction: "outbound" },
    );
    expect(replay).toMatchObject({
      created: false,
      ball: "them",
      state_revision: 2,
    });
    expect(
      runtime.calls.slice(before).map((call) => call.method),
    ).not.toContain("facets.attachments.revise");
    const again = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_3, 3_000),
    );
    expect(again.ball).toBe("us");
    expect(
      await readMoonSleepLoopState(runtime.invoke, again.loop_id),
    ).toMatchObject({
      inbound_count: 2,
      waiting_since: 3_000,
    });
  });

  it("treats a record no newer than a closed loop's last event as its replay, never a successor", async () => {
    const runtime = fakeRuntime();
    const first = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 5_000),
    );
    const closed = runtime.attachments.get(first.loop_id)!;
    // Evicted from the 50-record window, then the loop was closed.
    closed.values = {
      ...closed.values,
      state: "closed",
      event_record_ids_json: JSON.stringify([]),
    };
    const older = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_2, 4_000),
    );
    expect(older).toMatchObject({
      loop_id: first.loop_id,
      created: false,
      replayed: true,
    });
    expect(
      runtime.calls.filter((c) => c.method === "loops.create"),
    ).toHaveLength(1);
  });

  it("refuses to write into a closed loop when every successor is closed too", async () => {
    const runtime = fakeRuntime();
    let previous = await recordMoonSleepLoopEvent(
      { invoke: runtime.invoke },
      inbound(RECORD_1, 1_000),
    );
    // Close the original and its three successors in turn.
    for (let hop = 0; hop < 4; hop += 1) {
      const row = runtime.attachments.get(previous.loop_id)!;
      row.values = { ...row.values, state: "closed" };
      if (hop < 3) {
        previous = await recordMoonSleepLoopEvent(
          { invoke: runtime.invoke },
          inbound(`record_${String(hop + 2).repeat(64)}`, 2_000 + hop * 1_000),
        );
        expect(previous.created).toBe(true);
      }
    }
    await expect(
      recordMoonSleepLoopEvent(
        { invoke: runtime.invoke },
        inbound(`record_${"9".repeat(64)}`, 9_000),
      ),
    ).rejects.toThrow(/successors are all closed/u);
  });
});

describe("the same working state on a list, point read and retry", () => {
  it.each([
    { id: "another:state" },
    { subject_id: "another" },
    { subject_class: "nex.entity" },
    { domain_scope: "moonsleep.supply_operations" },
    { facet_definition_id: "different" },
    { definition_version: 2 },
    { attachment_slot: "watch" },
    { instance_key: "rival" },
    { revision: 0 },
    { lifecycle_state: undefined },
    { values: {} },
    { values: { state: "other" } },
  ])("refuses an unrelated or incomplete point read %#", async (change) => {
    const runtime = fakeRuntime();
    await recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_1, 1000));
    Object.assign(runtime.attachments.get(LOOP_ID)!, change);
    await expect(readMoonSleepLoopState(runtime.invoke, LOOP_ID)).rejects.toThrow(/loop state/i);
  });

  it.each([
    { id: "other" },
    { lifecycle_state: "closed" },
    { lifecycle_state: "superseded" },
    { lifecycle_state: undefined },
    { revision: undefined },
    { revision: 0 },
    { revision: 1.5 },
  ])(
    "rejects a wrong, retired or incomplete graph identity before attaching new evidence %#",
    async (change) => {
      const runtime = fakeRuntime();
      await recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_1, 1000));
      const original = runtime.invoke.getMockImplementation()!;
      runtime.invoke.mockImplementation(async (method, params) => {
        const reply = await original(method, params);
        if (method === "loops.get") {
          Object.assign((reply as { loop: object }).loop, change);
        }
        return reply;
      });
      await expect(
        recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_2, 2000)),
      ).rejects.toThrow(/loop/i);
      expect(runtime.attachments.get(LOOP_ID)?.revision).toBe(1);
      expect(runtime.calls.some((call) => call.method === "graph.relationships.assert")).toBe(
        false,
      );
      expect(runtime.receipts).toHaveLength(1);
    },
  );

  it("does not merge an event into a state closed after the replay guard", async () => {
    const runtime = fakeRuntime();
    await recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_1, 1000));
    const original = runtime.invoke.getMockImplementation()!;
    let reads = 0;
    runtime.invoke.mockImplementation(async (method, params) => {
      if (method === "facets.attachments.get" && ++reads === 2) {
        const current = runtime.attachments.get(LOOP_ID)!;
        current.values = { ...current.values, state: "closed" };
        current.revision += 1;
      }
      return original(method, params);
    });
    await expect(
      recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_2, 2000)),
    ).rejects.toThrow(/loop/i);
    expect(runtime.calls.some((c) => c.method === "graph.relationships.assert")).toBe(false);
    expect(runtime.attachments.get(LOOP_ID)?.revision).toBe(2);
    expect(runtime.attachments.get(LOOP_ID)?.values.state).toBe("closed");
  });

  it.each([
    "revision_conflict: subject revision is stale",
    "revision_conflict: subject resolution changed",
    "idempotency_conflict: idempotency key has different semantics",
  ])("does not treat a different evidence write as a replay (%s)", async (assertError) => {
    const runtime = fakeRuntime({ assertError });
    await recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_1, 1000));
    await expect(
      recordMoonSleepLoopEvent({ invoke: runtime.invoke }, inbound(RECORD_2, 2000)),
    ).rejects.toThrow(/loop/i);
    expect(runtime.attachments.get(LOOP_ID)?.revision).toBe(1);
  });
});

it("distinguishes a missing state from its missing or unavailable definition", async () => {
  const missing = async () => {
    throw new Error(`Facet ${LOOP_ID}:state not found`);
  };
  await expect(readMoonSleepLoopState(missing, LOOP_ID)).resolves.toBeNull();
  for (const problem of [
    "Facet Definition ops@1 not found",
    "endpoint not found",
    "Facet other:state not found",
  ]) {
    const failure = async () => {
      throw new Error(problem);
    };
    await expect(readMoonSleepLoopState(failure, LOOP_ID)).rejects.toThrow(problem);
  }
});
