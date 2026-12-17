import { describe, expect, it, vi } from "vitest";
import type { SupplyInputsHealth } from "./moonsleep-supply-inputs.js";
import type { JobScriptContext } from "./runtime.js";
import {
  MOONSLEEP_SUPPLY_AGENT_TURN_JOB_NAME,
  MOONSLEEP_SUPPLY_AGENT_EVENTS_JOB_NAME,
  MOONSLEEP_SUPPLY_AGENT_DECISION_JOB_NAME,
  turnInputsSnapshot,
  executeMoonSleepSupplyAgentDecision,
  executeMoonSleepSupplyAgentEvents,
  executeMoonSleepSupplyAgentTurn,
  parseMoonSleepSupplyAgentOutbox,
} from "./moonsleep-supply-agent.js";

const rid = (n: number) => `record_${n.toString(16).padStart(64, "0")}`;
const SCHEDULE = rid(1);
const EARLIER = rid(2);
const COUNT = rid(3);

const CONFIG = {
  agent_entity_id: "entity-supply-agent",
  workspace_id: "workspace-supply-claude",
  workspace_dir: "/var/lib/nex/state/workspaces/moonsleep-supply-operations-claude",
  role_config_id: "role-supply-claude",
  model_config_id: "model-opus",
  decision_job_id: "jobdef-decision",
};

function context(
  input: Record<string, unknown>,
  invoke = vi.fn(),
  config: Record<string, unknown> = CONFIG,
): JobScriptContext {
  return {
    job: { id: "job-turn", name: "turn", description: null, config },
    run: { id: "jobrun-turn-1", trigger_source: "manual", created_at: new Date(0).toISOString() },
    input,
    now: new Date("2026-09-23T22:30:00Z"),
    invoke,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as JobScriptContext;
}

function fakeStore(existing: Array<Record<string, unknown>> = []) {
  const upserts: Array<Record<string, unknown>> = [];
  return {
    upserts,
    store: {
      listAgentSessions: vi.fn(async () => existing),
      upsertAgentSession: vi.fn(async (row: Record<string, unknown>) => {
        upserts.push(row);
        return row;
      }),
    } as never,
  };
}

/** A reading as the agent writes it: Surewal's schedule PDF against the shipment record. */
function scheduleReading(extra: Record<string, unknown> = {}) {
  return {
    record_id: SCHEDULE,
    covers: [EARLIER, "not-a-record", SCHEDULE],
    platform: "alibaba",
    thread_id: "$2$41442601924$PNM@icbu",
    supplier: "surewal",
    counterparty_class: "supplier",
    loop_id: "loop_surewal_12",
    canonical_subject_id: "pi:swrc26012",
    topic: "logistics",
    case_file: "cases/SWRC26012.md",
    decision: "needs_tyler",
    summary:
      "Surewal's schedule ships SWRC26012 in three batches on Oct 8, 15 and 22; the outer covers are 3,500 over our plan.",
    read: [{ what: "0918 schedule.pdf page 1", reference: "attachment att_1" }],
    subject: {
      canonical_subject_id: "pi:swrc26012",
      resolved_object: "PI SWRC26012",
      confidence: "high",
    },
    facts: [
      {
        statement: "Batch 1 departs October 8",
        object: "SWRC26012-1",
        field: "departure",
        old: null,
        new: "2026-10-08",
        provenance: SCHEDULE,
      },
    ],
    proposals: [
      {
        proposal_type: "quantity_or_split",
        capability: "SC-C9",
        summary: "Confirm the 3,500 extra outer covers or ask Surewal to cut them.",
        target: "SWRC26012",
        params: { outer_over: 3500 },
      },
    ],
    draft: null,
    evidence_references: [SCHEDULE],
    policy_rows: ["SC-P60"],
    ...extra,
  };
}

describe("MoonSleep dedicated Supply Chain agent", () => {
  it("preserves job names and rejects missing input as a permanent error", async () => {
    expect(MOONSLEEP_SUPPLY_AGENT_TURN_JOB_NAME).toBe("moonsleep.supply_operations.agent_turn_v1");
    expect(MOONSLEEP_SUPPLY_AGENT_EVENTS_JOB_NAME).toBe("moonsleep.supply_operations.agent_events_v1");
    expect(MOONSLEEP_SUPPLY_AGENT_DECISION_JOB_NAME).toBe("moonsleep.supply_operations.agent_decision_v1");
    const ctx = context({});
    const result = executeMoonSleepSupplyAgentTurn(ctx);
    await expect(result).rejects.toMatchObject({
      message: "supply agent turn requires mode events, roundup or message",
      retryable: false,
    });
    await expect(result).rejects.toSatisfy((error) => Object.getPrototypeOf(error) === Error.prototype);
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("parses the outbox into readings with the ids the desk reads, and names every bad entry", () => {
    const { entries, errors } = parseMoonSleepSupplyAgentOutbox(
      JSON.stringify([
        scheduleReading(),
        { record_id: "record_nope", summary: "x" },
        scheduleReading(),
        { record_id: COUNT },
        { record_id: rid(4), summary: "LA's count.", proposals: { proposal_type: "pay" } },
      ]),
    );
    expect(errors).toEqual([
      "entry 1 names no record_id",
      `entry 2 repeats ${SCHEDULE}`,
      `${COUNT}: no summary`,
      `${rid(4)}: proposals must be arrays`,
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      record_id: SCHEDULE,
      covers: [EARLIER],
      case_file: "cases/SWRC26012.md",
      situation: {
        triggering_record_id: SCHEDULE,
        loop_id: "loop_surewal_12",
        supplier: "surewal",
        counterparty_class: "supplier",
        canonical_subject_id: "pi:swrc26012",
        topic: "logistics",
        thread: { platform: "alibaba", thread_id: "$2$41442601924$PNM@icbu" },
        thread_records: [{ record_id: SCHEDULE }, { record_id: EARLIER }],
      },
      envelope: { decision: "needs_tyler", policy_rows: ["SC-P60"] },
    });
    expect(parseMoonSleepSupplyAgentOutbox("not json").errors[0]).toMatch(/not JSON/u);
    expect(
      parseMoonSleepSupplyAgentOutbox(JSON.stringify({ readings: [scheduleReading()] })).entries,
    ).toHaveLength(1);
    expect(parseMoonSleepSupplyAgentOutbox("{}").errors).toEqual([
      "outbox is not a JSON array of readings",
    ]);
  });

  it("finishes a turn whose agent wrote no outbox, and says so", async () => {
    const { store } = fakeStore();
    const result = await executeMoonSleepSupplyAgentTurn(
      context({ mode: "message", message: "Where is PO10-1?" }),
      {
        store,
        runTurn: (async () => ({
          reply: { text: "PO10-1 sails October 13.", turnId: "turn-2", message: {} },
          requestId: "r",
          polls: 1,
          resends: 0,
          sessionId: "s",
        })) as never,
        readOutbox: async () => {
          throw new Error("ENOENT");
        },
        prepare: async () => ({
          session_dir: "/state/sessions/today",
          seeded: [],
          links: { linked: [], kept: [] },
        }),
        inputsSnapshot: async (_ctx: JobScriptContext, read: () => Promise<SupplyInputsHealth>) =>
          read(),
        readInputs: async () => ({ read: "ok", stalled: [], note: "" }),
      },
    );
    expect(result).toMatchObject({
      outbox_entries: 0,
      decisions: [],
      reply: "PO10-1 sails October 13.",
    });
    expect((result.errors as string[])[0]).toMatch(/^no outbox at outbox\/jobrun-turn-1\.json/u);
  });

  it("keys each reading by the intake's ids, finds a reading an earlier attempt recorded, and retries a lost one", async () => {
    const { store } = fakeStore();
    const second = scheduleReading({
      record_id: COUNT,
      loop_id: "loop_typo",
      supplier: "surewell",
    });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let failCount = true;
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "jobs.runs.list" && params.job_definition_id === "jobdef-intake") {
        return params.record_id === COUNT
          ? {
              runs: [
                {
                  id: "jobrun-intake-count",
                  created_at: "2026-09-23T15:00:00Z",
                  input_json: JSON.stringify({
                    event: { properties: { thread_id: "thread-borden" } },
                  }),
                  output_json: JSON.stringify({
                    admitted: true,
                    supplier: "borden",
                    counterparty_class: "place",
                    counterparty_contact: "jim@bordentextile.com",
                    platform: "gmail",
                    topic: "receipt",
                    loop: { loop_id: null, skipped: "place_mail_opens_no_supply_loop" },
                  }),
                },
              ],
            }
          : { runs: [] };
      }
      if (method === "jobs.runs.list" && params.idempotency_key) {
        return { runs: [{ id: "jobrun-decision-held" }] };
      }
      if (method === "jobs.invoke") {
        const input = params.input as { record_id: string };
        if (input.record_id === SCHEDULE) {
          throw new Error("idempotency_key_payload_mismatch: held by attempt 1");
        }
        if (failCount) {
          throw new Error("jobs.invoke failed: UNAVAILABLE");
        }
        return { run: { id: "jobrun-decision-count" } };
      }
      throw new Error(`unexpected ${method}`);
    });
    const deps = {
      store,
      runTurn: (async () => ({
        reply: { text: "Read 2.", turnId: "turn-9", message: {} },
        requestId: "r",
        polls: 1,
        resends: 0,
        sessionId: "s",
      })) as never,
      readOutbox: async () => JSON.stringify([scheduleReading(), second]),
      prepare: async () => ({
        session_dir: "/state/sessions/today",
        seeded: [],
        links: { linked: [], kept: [] },
      }),
      inputsSnapshot: async (_ctx: JobScriptContext, read: () => Promise<SupplyInputsHealth>) =>
        read(),
      readInputs: async () => ({ read: "ok" as const, stalled: [], note: "" }),
    };
    const ctx = context({ mode: "events", events: ["x"] }, invoke as never, {
      ...CONFIG,
      intake_job_id: "jobdef-intake",
    });
    await expect(executeMoonSleepSupplyAgentTurn(ctx, deps)).rejects.toThrow(
      /could not record 1 of 2 readings: .*UNAVAILABLE/u,
    );
    failCount = false;
    const retried = await executeMoonSleepSupplyAgentTurn(ctx, deps);
    expect(retried.decisions).toEqual([
      {
        record_id: SCHEDULE,
        decision_run_id: "jobrun-decision-held",
        decision: "needs_tyler",
        admitted_earlier: true,
      },
      { record_id: COUNT, decision_run_id: "jobrun-decision-count", decision: "needs_tyler" },
    ]);
    const countInvoke = calls.findLast(
      (call) =>
        call.method === "jobs.invoke" &&
        (call.params.input as { record_id: string }).record_id === COUNT,
    );
    expect(countInvoke).toBeDefined();
    expect(
      (countInvoke!.params.input as { situation: Record<string, unknown> }).situation,
    ).toMatchObject({
      triggering_record_id: COUNT,
      loop_id: null,
      supplier: "borden",
      counterparty_class: "place",
      counterparty_contact: "jim@bordentextile.com",
      topic: "receipt",
      thread: { platform: "gmail", thread_id: "thread-borden" },
      intake_run_id: "jobrun-intake-count",
      ids_from: "intake",
    });
  });

  it("keeps the original input health on retry without resampling", async () => {
    let inputs: unknown = null;
    const ctx = context(
      {},
      vi.fn(async (_method, params) => {
        inputs ??= params.inputs ?? null;
        return { inputs };
      }),
    );
    const read = vi.fn(async () => ({ read: "ok" as const, stalled: ["Alibaba"], note: "down" }));
    const first = await turnInputsSnapshot(ctx, read);
    expect(await turnInputsSnapshot(ctx, read)).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("takes who the counterparty is from the intake, over the reader's word", async () => {
    const [entry] = parseMoonSleepSupplyAgentOutbox(
      JSON.stringify([scheduleReading({ counterparty_class: "supplier" })]),
    ).entries;
    const out = await executeMoonSleepSupplyAgentDecision(
      context(
        {
          record_id: SCHEDULE,
          situation: {
            ...entry.situation,
            counterparty_class: "place",
            loop_id: null,
            ids_from: "intake",
          },
          envelope: entry.envelope,
        },
        vi.fn(),
        {},
      ),
    );
    expect((out.proposal as Record<string, unknown>).counterparty_class).toBe("place");
    const agentOnly = await executeMoonSleepSupplyAgentDecision(
      context(
        {
          record_id: SCHEDULE,
          situation: { ...entry.situation, loop_id: null },
          envelope: entry.envelope,
        },
        vi.fn(),
        {},
      ),
    );
    expect((agentOnly.proposal as Record<string, unknown>).counterparty_class).toBe("supplier");
  });

  it("fails a reading whose every read came back unavailable instead of recording nothing", async () => {
    const [entry] = parseMoonSleepSupplyAgentOutbox(
      JSON.stringify([
        scheduleReading({
          decision: "nothing",
          proposals: [],
          facts: [],
          read: [{ what: "thread", reference: "unavailable: Unauthorized" }],
        }),
      ]),
    ).entries;
    await expect(
      executeMoonSleepSupplyAgentDecision(
        context({ record_id: SCHEDULE, situation: entry.situation, envelope: entry.envelope }),
      ),
    ).rejects.toThrow(/read no evidence/u);
  });

  it("refuses a decision without a message, a summary, or for another message", async () => {
    await expect(executeMoonSleepSupplyAgentDecision(context({}))).rejects.toThrow(/record_id/u);
    await expect(
      executeMoonSleepSupplyAgentDecision(
        context({
          record_id: SCHEDULE,
          situation: { triggering_record_id: COUNT },
          envelope: { summary: "x" },
        }),
      ),
    ).rejects.toThrow(/another message/u);
  });

  it("reports loop bookkeeping it could not do, and still records the reading", async () => {
    const [entry] = parseMoonSleepSupplyAgentOutbox(JSON.stringify([scheduleReading()])).entries;
    const noActor = await executeMoonSleepSupplyAgentDecision(
      context(
        { record_id: SCHEDULE, situation: entry.situation, envelope: entry.envelope },
        vi.fn(),
        {},
      ),
    );
    expect(noActor.loop).toEqual({
      loop_id: "loop_surewal_12",
      skipped: "no loop actor in job configuration",
    });
    const refused = await executeMoonSleepSupplyAgentDecision(
      context(
        { record_id: SCHEDULE, situation: entry.situation, envelope: entry.envelope },
        vi.fn(async () => {
          throw new Error("loops refused");
        }) as never,
        { loop_actor_entity_id: "entity-loop-actor" },
      ),
    );
    expect(refused).toMatchObject({ ok: true, decision: "needs_tyler" });
    expect(refused.loop).toMatchObject({
      loop_id: "loop_surewal_12",
      error: expect.stringMatching(/refused/u),
    });
  });

  function intakeRun(
    id: string,
    createdAt: string,
    output: Record<string, unknown>,
    properties: Record<string, unknown> = {},
  ) {
    return {
      id,
      created_at: createdAt,
      input_json: JSON.stringify({ event: { properties } }),
      output_json: JSON.stringify(output),
    };
  }

  const surewalMessage = (recordId: string, extra: Record<string, unknown> = {}) => ({
    ok: true,
    source_record_id: recordId,
    platform: "alibaba",
    supplier: "surewal",
    counterparty_class: "supplier",
    counterparty_contact: "alibaba:$2$41442601924$PNM@icbu",
    topic: "logistics",
    canonical_subject_id: "pi:swrc26012",
    admitted: true,
    loop: { loop_id: "loop_surewal_12" },
    input_events: [
      {
        source: "alibaba",
        change: "alibaba_message",
        at: Date.parse("2026-09-23T14:00:00Z"),
        summary: "surewal logistics: 0918 shipping schedule",
        wake: true,
      },
    ],
    ...extra,
  });

  function eventsRuntime(opts: {
    paused?: boolean;
    busy?: string;
    previousCursor?: number;
    previousIds?: string[];
    previousRoundup?: number;
    admitted?: Array<Record<string, unknown>>;
    intake?: Array<Record<string, unknown>>;
    open?: Array<Record<string, unknown>>;
    byId?: Record<string, Record<string, unknown>>;
    previousPending?: string[];
    heldTurn?: boolean;
    now?: string;
  }) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const intake = opts.intake ?? [
      intakeRun("i_new", "2026-09-23T22:25:00Z", surewalMessage(SCHEDULE)),
      intakeRun(
        "i_skip",
        "2026-09-23T22:24:00Z",
        surewalMessage(COUNT, { admitted: false, skip_reason: "automatic_reply" }),
      ),
      intakeRun(
        "i_send",
        "2026-09-23T22:22:00Z",
        surewalMessage(EARLIER, {
          admitted: false,
          skip_reason: "outbound_history_only",
          input_events: [{ change: "alibaba_our_send", summary: "our send to surewal: ok" }],
        }),
      ),
      intakeRun("i_old", "2026-09-23T22:00:00Z", surewalMessage(rid(9))),
    ];
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "jobs.runs.list") {
        if (params.job_definition_id === "job-events") {
          return {
            runs:
              opts.previousCursor || opts.previousRoundup
                ? [
                    {
                      id: "jobrun-events-0",
                      output_json: JSON.stringify({
                        cursor_ms: opts.previousCursor,
                        cursor_ids: opts.previousIds ?? [],
                        roundup_ms: opts.previousRoundup,
                        pending_intake_ids: opts.previousPending ?? [],
                      }),
                    },
                  ]
                : [],
          };
        }
        if (params.job_definition_id === "job-turn" && params.trigger_source) {
          return { runs: opts.admitted ?? [] };
        }
        if (params.job_definition_id === "job-turn" && params.idempotency_key) {
          return { runs: [{ id: "jobrun-turn-held" }] };
        }
        if (params.job_definition_id === "job-turn") {
          return { runs: opts.busy === params.status ? [{ id: "jobrun-turn-busy" }] : [] };
        }
        if (params.job_definition_id === "job-intake") {
          if (params.status !== "completed") {
            return { runs: (opts.open ?? []).filter((run) => run.status === params.status) };
          }
          const offset = Number(params.offset) || 0;
          return { runs: intake.slice(offset, offset + Number(params.limit)) };
        }
      }
      if (method === "jobs.runs.get") {
        const run = opts.byId?.[String(params.id)];
        if (!run) {
          throw new Error("job run not found");
        }
        return { run };
      }
      if (method === "jobs.invoke") {
        if (opts.heldTurn) {
          throw new Error("idempotency_key_payload_mismatch");
        }
        return { run: { id: "jobrun-turn-events" } };
      }
      throw new Error(`unexpected ${method}`);
    });
    const ctx = {
      job: {
        id: "job-events",
        name: "events",
        description: null,
        config: {
          intake_job_id: "job-intake",
          turn_job_id: "job-turn",
          paused: opts.paused ?? false,
        },
      },
      run: { id: "jobrun-events-1", trigger_source: "schedule", created_at: "" },
      input: {},
      now: new Date(opts.now ?? "2026-09-23T22:30:00Z"),
      invoke,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as JobScriptContext;
    return { ctx, calls, invoked: () => calls.filter((call) => call.method === "jobs.invoke") };
  }

  it("sends what completed since the last pass as one events turn, oldest first, and moves its cursor", async () => {
    const previous = Date.parse("2026-09-23T22:10:00Z");
    const runtime = eventsRuntime({ previousCursor: previous });
    const out = await executeMoonSleepSupplyAgentEvents(runtime.ctx);
    expect(runtime.invoked()).toHaveLength(1);
    const params = runtime.invoked()[0].params as {
      job_id: string;
      idempotency_key: string;
      input: {
        mode: string;
        events: string[];
        event_cursor_ms: number;
        event_cursor_ids: string[];
      };
    };
    expect(params.job_id).toBe("job-turn");
    expect(params.idempotency_key).toMatch(/^moonsleep:supply-agent-events:[0-9a-f]{24}$/u);
    expect(params.input.mode).toBe("events");
    expect(params.input.events).toHaveLength(2);
    expect(params.input.events[0]).toMatch(/^We sent Surewal/u);
    expect(params.input.events[1]).toMatch(
      new RegExp(`^New message from Surewal .*record ${SCHEDULE}`, "u"),
    );
    const at = Date.parse("2026-09-23T22:25:00Z");
    expect(params.input).toMatchObject({ event_cursor_ms: at, event_cursor_ids: ["i_new"] });
    expect(out).toMatchObject({
      events: 2,
      overflow: 0,
      turn_run_id: "jobrun-turn-events",
      cursor_ms: at,
    });
  });

  it("stays paused by default with its cursor at now, and leaves events for the next pass while a turn runs", async () => {
    const paused = eventsRuntime({ paused: true, previousCursor: 5 });
    expect(await executeMoonSleepSupplyAgentEvents(paused.ctx)).toMatchObject({
      paused: true,
      cursor_ms: Date.parse("2026-09-23T22:30:00Z"),
    });
    expect(paused.invoked()).toHaveLength(0);
    const busy = eventsRuntime({ busy: "queued", previousCursor: 7 });
    expect(await executeMoonSleepSupplyAgentEvents(busy.ctx)).toMatchObject({
      deferred: "a turn is queued",
      cursor_ms: 7,
    });
    expect(busy.invoked()).toHaveLength(0);
    // The first pass ever looks back ten minutes: only the 22:22 send and the 22:25 message.
    const first = eventsRuntime({});
    expect(await executeMoonSleepSupplyAgentEvents(first.ctx)).toMatchObject({ events: 2 });
  });

  it("never skips a run created before the cursor that completed after it, nor one completed at the cursor's instant", async () => {
    const cursor = Date.parse("2026-09-23T22:20:00Z");
    const late = {
      ...intakeRun("i_late", "2026-09-23T22:15:00Z", surewalMessage(rid(21))),
      completed_at: "2026-09-23T22:24:00Z",
    };
    const tie = {
      ...intakeRun("i_tie", "2026-09-23T22:19:00Z", surewalMessage(rid(22))),
      completed_at: "2026-09-23T22:20:00Z",
    };
    const seenTie = {
      ...intakeRun("i_seen", "2026-09-23T22:18:00Z", surewalMessage(rid(23))),
      completed_at: "2026-09-23T22:20:00Z",
    };
    const runtime = eventsRuntime({
      previousCursor: cursor,
      previousIds: ["i_seen"],
      intake: [late, tie, seenTie],
    });
    await executeMoonSleepSupplyAgentEvents(runtime.ctx);
    const events = (runtime.invoked()[0].params.input as { events: string[] }).events;
    expect(events.map((line) => line.match(/record (record_[0-9a-f]+)/u)?.[1])).toEqual([
      rid(22),
      rid(21),
    ]);
  });

  it("reads by id a run it saw open, however long before the cursor it was created, and names what is open now", async () => {
    const cursor = Date.parse("2026-09-23T22:20:00Z");
    // Created at 20:00, queued through a roll, completed at 22:25: the scan stops long before it.
    const late = {
      ...intakeRun("i_late", "2026-09-23T20:00:00Z", surewalMessage(rid(31))),
      status: "completed",
      completed_at: "2026-09-23T22:25:00Z",
    };
    const fresh = Array.from({ length: 200 }, (_, index) =>
      intakeRun(
        `i_fresh_${index}`,
        new Date(Date.parse("2026-09-23T21:19:00Z") + index).toISOString(),
        surewalMessage(COUNT, { admitted: false, skip_reason: "automatic_reply" }),
      ),
    );
    const runtime = eventsRuntime({
      previousCursor: cursor,
      previousPending: ["i_late"],
      intake: fresh,
      open: [
        { id: "i_queued", status: "queued" },
        { id: "i_running", status: "running" },
      ],
      byId: { i_late: late },
    });
    const out = await executeMoonSleepSupplyAgentEvents(runtime.ctx);
    const events = (runtime.invoked()[0].params.input as { events: string[] }).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toContain(`record ${rid(31)}`);
    expect(out).toMatchObject({
      events: 1,
      cursor_ms: Date.parse("2026-09-23T22:25:00Z"),
      pending_intake_ids: ["i_queued", "i_running"],
    });
  });

  it("fails the pass when a tracked run cannot be read, and waits while the intake has too many open runs", async () => {
    const runtime = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T22:20:00Z"),
      previousPending: ["i_gone"],
      intake: [],
    });
    await expect(executeMoonSleepSupplyAgentEvents(runtime.ctx)).rejects.toThrow(
      /job run not found/u,
    );
    expect(runtime.invoked()).toHaveLength(0);
    const flooded = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T22:20:00Z"),
      previousPending: ["i_kept"],
      open: Array.from({ length: 1_000 }, (_, index) => ({ id: `i_q${index}`, status: "queued" })),
    });
    const waited = await executeMoonSleepSupplyAgentEvents(flooded.ctx);
    expect(waited).toMatchObject({
      deferred: "1000+ intake runs queued",
      cursor_ms: Date.parse("2026-09-23T22:20:00Z"),
    });
    // Every run seen open is carried, with what was already tracked (Codex on #939).
    expect(waited.pending_intake_ids).toHaveLength(1_001);
    expect((waited.pending_intake_ids as string[]).slice(0, 2)).toEqual(["i_kept", "i_q0"]);
    expect(flooded.invoked()).toHaveLength(0);
  });

  it("refuses to move past a backlog deeper than it can read", async () => {
    const deep = Array.from({ length: 10_001 }, (_, index) =>
      intakeRun(
        `i_${index}`,
        new Date(Date.parse("2026-09-23T22:29:00Z") - index).toISOString(),
        surewalMessage(rid(5000 + index)),
      ),
    );
    const runtime = eventsRuntime({
      previousCursor: Date.parse("2026-09-01T00:00:00Z"),
      intake: deep,
    });
    await expect(executeMoonSleepSupplyAgentEvents(runtime.ctx)).rejects.toThrow(
      /more than 10000 intake runs since the cursor/u,
    );
    expect(runtime.invoked()).toHaveLength(0);
  });

  it("gives two quiet days' roundups different keys", async () => {
    const quiet = Date.parse("2026-09-22T22:26:00Z");
    const day1 = eventsRuntime({
      previousCursor: quiet,
      previousRoundup: Date.parse("2026-09-21T12:00:00Z"),
      intake: [],
      now: "2026-09-22T13:00:00Z",
    });
    const day2 = eventsRuntime({
      previousCursor: quiet,
      previousRoundup: Date.parse("2026-09-22T12:00:00Z"),
      intake: [],
      now: "2026-09-23T13:00:00Z",
    });
    await executeMoonSleepSupplyAgentEvents(day1.ctx);
    await executeMoonSleepSupplyAgentEvents(day2.ctx);
    const key1 = day1.invoked()[0].params.idempotency_key;
    const key2 = day2.invoked()[0].params.idempotency_key;
    expect(key1).not.toBe(key2);
  });

  it("takes at most a turn's worth, keeps the rest for the next pass, and makes room for a due roundup", async () => {
    const many = Array.from({ length: 205 }, (_, index) => ({
      ...intakeRun(
        `i_${String(index).padStart(3, "0")}`,
        new Date(Date.parse("2026-09-23T22:11:00Z") + index * 1000).toISOString(),
        surewalMessage(rid(1000 + index)),
      ),
    })).toReversed();
    const runtime = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T22:10:00Z"),
      previousRoundup: Date.parse("2026-09-22T12:00:00Z"),
      intake: many,
    });
    const out = await executeMoonSleepSupplyAgentEvents(runtime.ctx);
    const input = runtime.invoked()[0].params.input as {
      events: string[];
      event_cursor_ms: number;
      roundup_ms: number;
    };
    expect(input.events).toHaveLength(200);
    expect(input.events[0]).toMatch(/^Scheduled roundup, 7am Central/u);
    expect(input.roundup_ms).toBe(Date.parse("2026-09-23T12:00:00Z"));
    // 199 messages went: the cursor stands at the 199th, and six wait.
    expect(input.event_cursor_ms).toBe(Date.parse("2026-09-23T22:11:00Z") + 198 * 1000);
    expect(out).toMatchObject({ events: 200, overflow: 6 });
  });

  it("reconciles from the turn a lost pass admitted, never sending its events twice, and finds a held turn", async () => {
    const sent = Date.parse("2026-09-23T22:25:00Z");
    const reconciled = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T22:10:00Z"),
      admitted: [
        {
          id: "jobrun-turn-earlier",
          input_json: JSON.stringify({
            mode: "events",
            event_cursor_ms: sent,
            event_cursor_ids: ["i_new"],
            roundup_ms: Date.parse("2026-09-23T12:00:00Z"),
          }),
        },
      ],
    });
    expect(await executeMoonSleepSupplyAgentEvents(reconciled.ctx)).toMatchObject({
      events: 0,
      cursor_ms: sent,
      roundup_ms: Date.parse("2026-09-23T12:00:00Z"),
    });
    expect(reconciled.invoked()).toHaveLength(0);
    const held = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T22:10:00Z"),
      heldTurn: true,
    });
    expect(await executeMoonSleepSupplyAgentEvents(held.ctx)).toMatchObject({
      events: 2,
      turn_run_id: "jobrun-turn-held",
    });
  });
});
