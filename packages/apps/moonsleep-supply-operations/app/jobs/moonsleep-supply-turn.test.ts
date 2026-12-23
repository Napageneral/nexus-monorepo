import { describe, expect, it, vi } from "vitest";
import type { SessionAccess } from "./runtime.js";
import type { JobScriptContext } from "./runtime.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { inputsLine, readMoonSleepSupplyInputs } from "./moonsleep-supply-inputs.js";
import { INTERNAL_MOONSLEEP_SUPPLY_TURN_JOB_NAME } from "./moonsleep-supply-turn-contract.js";
import {
  buildMoonSleepSupplyTurnPrompt,
  factValue,
  everySupplyReadUnavailable,
  executeMoonSleepSupplyTurn,
  guidanceNumbers,
  resolveSupplyBurst,
  normalizeMoonSleepSupplyEnvelope,
  parseMoonSleepSupplyTurnEnvelope,
  parseSupplyGuidance,
} from "./moonsleep-supply-turn.js";
import { runMoonSleepMainSessionTurn } from "./session-turn.js";

const recordId = `record_${"a".repeat(64)}`;
const earlierRecordId = `record_${"b".repeat(64)}`;

/** A sealed Situation as build_situation_v1 queues it (evidence_cutoff stripped to null). */
const situation = {
  no_effect: true,
  supplier: "gap",
  counterparty_class: "packaging",
  counterparty_contact: "ar@greatampack.com",
  triggering_record_id: recordId,
  loop_id: "loop_" + "1".repeat(40),
  canonical_subject_id: "po:6",
  subject_inherited: false,
  topic: "payment",
  refs: [
    { type: "po", value: "6" },
    { type: "invoice", value: "INV-20419" },
  ],
  thread: { platform: "gmail", thread_id: "thread-gap-1" },
  thread_records: [
    {
      record_id: recordId,
      timestamp: 1_758_100_000_000,
      sender: "ar@greatampack.com",
      speaker: "ar",
      direction: "inbound",
      subject: "Invoice INV-20419 for PO 6 polybags",
      excerpt: "Please find attached invoice INV-20419, due on receipt.",
      attachments: [
        {
          id: "alibaba:attachment:a1",
          filename: "INV-20419.pdf",
          content_type: "application/pdf",
          byte_count: 1000,
        },
      ],
      attachment_count: 9,
    },
    {
      record_id: earlierRecordId,
      timestamp: 1_758_000_000_000,
      sender: "tyler@moonsleep.co",
      speaker: "tyler",
      direction: "outbound",
      subject: "PO 6 polybags",
      excerpt: "Confirming PO 6 for 10,000 polybags.",
    },
  ],
  affected_loops: [{ loop_id: "loop_" + "1".repeat(40), ball: "us", state: "open" }],
  loop_evidence: null,
  evidence_cutoff: null,
};
const situationDigest = canonicalJsonSha256(situation);

const envelopeReply = [
  "Read the thread and the control tower.",
  "```json",
  JSON.stringify({
    decision: "needs_tyler",
    summary: "GAP invoiced PO 6 (INV-20419); paying it is Tyler's call under SC-P31.",
    read: [
      { what: "thread", reference: recordId },
      { what: "control_tower", reference: "po:6" },
    ],
    subject: {
      canonical_subject_id: "po:6",
      resolved_object: "Purchase Order 6",
      confidence: "high",
    },
    facts: [],
    proposals: [
      {
        proposal_type: "pay",
        capability: "sc-c21",
        summary: "Pay INV-20419",
        target: "po:6",
        params: {
          invoice: "INV-20419",
          due_days: 30,
          nested: { dropped: true },
          constructor: "never",
          prototype: true,
        },
        amount: "USD 1,240.00",
        needs: "Tyler",
      },
    ],
    draft: null,
    counterparty_class: "packaging",
    topic: "payment",
    evidence_references: [recordId, "po:6"],
    policy_rows: ["SC-P31"],
  }),
  "```",
].join("\n");

/** A run of the supply turn job as jobs.runs.list lists it: its sealed Situation as input, its output. */
function burstRun(
  id: string,
  status: string,
  s: Record<string, unknown>,
  createdAt: string,
  output?: Record<string, unknown>,
) {
  return {
    id,
    status,
    created_at: createdAt,
    input_json: JSON.stringify({ situation: s, situation_digest: canonicalJsonSha256(s) }),
    ...(output
      ? { output_json: JSON.stringify({ triggering_record_id: s.triggering_record_id, ...output }) }
      : {}),
  };
}

function fakeStore() {
  const sessions = new Map<string, Record<string, unknown>>();
  return {
    sessions,
    store: {
      listAgentSessions: async () => Array.from(sessions.values()),
      listAgentSessionMessages: async () => [],
      upsertAgentSession: async (session: Record<string, unknown>) => {
        sessions.set(String(session.id), session);
      },
    } as unknown as SessionAccess,
  };
}

function turnContext(
  input: Record<string, unknown>,
  options: {
    reply?: string;
    /** The manager session's reply; the child's `reply` by default. */
    managerReply?: string;
    /** Messages already in the manager's transcript (Tyler's guidance among them). */
    managerHistory?: Array<Record<string, unknown>>;
    loopFailure?: boolean;
    /** What jobs.runs.list answers per status (queued runs of this job, completed runs). */
    runs?: Record<string, Array<Record<string, unknown>>>;
    /** What inspect focus=inputs answers; every input current by default. */
    inputs?: Record<string, unknown> | "throw";
    /** Tyler's standing guidance as the job's configuration carries it. */
    guidance?: Array<Record<string, unknown>>;
  } = {},
) {
  const reply = options.reply ?? envelopeReply;
  const managerReply = options.managerReply ?? reply;
  const sentBySession = new Map<string, string>();
  const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "agents.sessions.send":
        sentBySession.set(String(params.sessionId), String(params.message));
        return { status: "queued", request_id: String(params.idempotency_key) };
      case "agents.sessions.history": {
        const sessionId = String(params.session_id);
        const sentPrompt = sentBySession.get(sessionId);
        const isManager = sessionId === "session:moonsleep-supply-operations:main";
        return {
          messages: [
            ...(isManager ? (options.managerHistory ?? []) : []),
            ...(sentPrompt
              ? [
                  { role: "user", content: sentPrompt, turn_id: "jobrun-supply-turn-1" },
                  {
                    role: "assistant",
                    content: isManager ? managerReply : reply,
                    turn_id: "jobrun-supply-turn-1",
                  },
                ]
              : []),
          ],
        };
      }
      case "agents.wait":
        return { status: "completed" };
      case "moonsleep.supply_operations.inspect":
        if (params.focus !== "inputs") {
          throw new Error(`unexpected inspect focus ${String(params.focus)}`);
        }
        if (options.inputs === "throw") {
          throw new Error("ops API unreachable");
        }
        return options.inputs ?? { focus: "inputs", status: "ok", inputs_stalled: [], note: "" };
      case "jobs.runs.list": {
        const pageKey =
          Number(params.offset) > 0 ? `${String(params.status)}:page2` : String(params.status);
        return { runs: options.runs?.[pageKey] ?? [] };
      }
      case "graph.configurations.register":
        if (options.loopFailure) {
          throw new Error("graph unavailable");
        }
        return { basis: { basis_type: "governed_configuration" }, replayed: false };
      case "facets.definitions.get":
        return { definition: { id: params.id, definition_version: 1 } };
      case "loops.get":
        return { loop: { id: params.id, revision: 3, lifecycle_state: "open" } };
      case "facets.attachments.get":
        return {
          attachment: {
            id: params.id,
            subject_id: String(params.id).slice(0, -6),
            subject_class: "nex.loop",
            facet_definition_id: "moonsleep.supply_operations.loop_state",
            definition_version: 1,
            domain_scope: "moonsleep.supply_operations",
            attachment_slot: "state",
            revision: 2,
            lifecycle_state: "active",
            values: {
              state: "open",
              ball: "us",
              counterparty_class: "packaging",
              supplier: "gap",
              canonical_subject_id: "po:6",
              topic: "payment",
              inbound_count: 1,
              outbound_count: 1,
              last_triage: null,
              last_investigation_run_id: null,
              order_refs: [],
              hold_refs: [],
            },
          },
        };
      case "facets.attachments.revise":
        return {
          attachment: {
            ...params,
            revision: 3,
            values: params.values,
            lifecycle_state: "active",
          },
          replayed: false,
        };
      case "memory.evidence.foundation.create":
        return {
          episode: { episode_id: "episode-1" },
          facts: [{ item: { fact: { id: "fact_test" } }, reused: false }],
          sets: [{ set: { id: "evidence_set_test" }, reused: false }],
          reused: false,
        };
      case "memory.evidence.observations.head.get":
        return { item: null };
      case "memory.evidence.observations.commit":
        return {
          item: {
            observation: { id: "observation_test" },
            receipt: { receipt_id: "receipt_test", new_head_id: "observation_test" },
          },
          reused: false,
        };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  const ctx: JobScriptContext = {
    job: {
      id: "jobdef_moonsleep_supply_turn_v1",
      name: "supply-turn",
      description: null,
      config: {
        agent_entity_id: "entity_supply_agent",
        loop_actor_entity_id: "entity_supply_actor",
        workspace_id: "workspace-supply",
        workspace_dir: "/var/lib/nex/state/workspaces/moonsleep-supply-operations-agent",
        role_config_id: "role-reader-1",
        model_config_id: "model-astra-high",
        ...(options.guidance ? { guidance: options.guidance } : {}),
      },
    },
    run: {
      id: "jobrun-supply-turn-1",
      trigger_source: "moonsleep_supply_situation_ready",
      created_at: "2026-09-18T16:00:03.000Z",
    },
    abortSignal: new AbortController().signal,
    input,
    invoke: invoke as JobScriptContext["invoke"],
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date("2026-09-18T02:00:00.000Z"),
  };
  return { ctx, invoke };
}

describe("MoonSleep supply turn", () => {
  it("resends once after worker loss and binds the reply to the original marker", async () => {
    const { ctx, invoke } = turnContext(
      {},
      {
        runs: {
          failed: [{ status: " failed ", input: { request_id: " child " }, error: " lease_lost " }],
        },
      },
    );
    const message = {
      role: " assistant ",
      __nexus: { turn_id: " turn-2 " },
      content: [null, [], { text: 42 }, { text: "  ready " }, { text: " now  " }],
    };
    const history = vi
      .fn()
      .mockResolvedValueOnce({ messages: [null, []] })
      .mockResolvedValue({
        messages: [{ role: "user", text: "Run child.", turn_id: "turn-2" }, message],
      });
    ctx.invoke = (method, params) =>
      method === "agents.sessions.history" ? history() : invoke(method, params);
    const result = await runMoonSleepMainSessionTurn(ctx, {
      sessionId: "supply",
      turnKey: "child",
      prompt: "Run child.",
      workflow: "supply",
      runContext: {},
      replyWaitMs: 10_000,
      deps: { wait: async () => {} },
    });
    const sends = invoke.mock.calls.filter(([method]) => method === "agents.sessions.send");
    expect(sends.map(([, params]) => params.idempotency_key)).toEqual(["child", "child:resend1"]);
    expect(result).toMatchObject({
      requestId: "child:resend1",
      resends: 1,
      polls: 2,
      reply: { turnId: "turn-2", text: "ready \n now" },
    });
    expect(result.reply.message).toBe(message);
  });

  it("preserves job names and rejects missing input as a permanent error", async () => {
    expect(INTERNAL_MOONSLEEP_SUPPLY_TURN_JOB_NAME).toBe("moonsleep.supply_operations.turn_v1");
    const { ctx } = turnContext({});
    const result = executeMoonSleepSupplyTurn(ctx);
    await expect(result).rejects.toMatchObject({
      message: "supply turn requires a sealed situation",
      retryable: false,
    });
    await expect(result).rejects.toSatisfy(
      (error) => Object.getPrototypeOf(error) === Error.prototype,
    );
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("runs one turn in the main supply session and answers the decision ledger", async () => {
    const { ctx, invoke } = turnContext({ situation, situation_digest: situationDigest });
    const { store, sessions } = fakeStore();
    const output = await executeMoonSleepSupplyTurn(ctx, {
      store,
      wait: async () => undefined,
    });

    expect(output).toMatchObject({
      ok: true,
      no_effect: true,
      effects_allowed: false,
      supplier: "gap",
      loop_id: situation.loop_id,
      canonical_subject_id: "po:6",
      topic: "payment",
      decision: "needs_tyler",
      supply_agent_session_id: "session:moonsleep-supply-operations:main",
      prompt_version: "moonsleep_supply_turn_v1",
      situation_digest: situationDigest,
    });
    const proposal = output.proposal as Record<string, unknown>;
    expect(proposal).toMatchObject({
      status: "pending_review",
      decision: "needs_tyler",
      decision_raw: null,
      draft: null,
      policy_rows: ["SC-P31"],
      counterparty_class: "packaging",
    });
    // The action as fields: the capability from the store's table decides who approves and how it
    // runs; the model's numbers are scalars only, and no key is named kind.
    expect(proposal.proposals).toEqual([
      {
        proposal_type: "pay",
        summary: "Pay INV-20419",
        capability: "SC-C21",
        target: "po:6",
        params: { invoice: "INV-20419", due_days: 30 },
        approval: "Tyler only",
        write_path: "Mercury, by Tyler",
        amount: "USD 1,240.00",
        needs: "Tyler",
      },
    ]);
    // No field named `kind` anywhere in the run output outside the raw envelope.
    const withoutEnvelope = JSON.stringify({
      ...output,
      proposal: { ...proposal, envelope: null },
    });
    expect(withoutEnvelope).not.toContain('"kind"');
    // The evidence references carry the whole thread plus what the agent read, once each.
    expect(proposal.evidence_references).toEqual(["po:6", recordId, earlierRecordId]);
    expect(output.loop).toMatchObject({ loop_id: situation.loop_id, ball: "tyler" });
    // The one session is created bound to the reader role and the Astra config.
    expect(sessions.get("session:moonsleep-supply-operations:main")).toMatchObject({
      role_config_id: "role-reader-1",
      model_config_id: "model-astra-high",
      origin: "moonsleep_supply_operations",
    });
    // Two turns: the loop's child reads and reports under its own key; the manager decides under
    // the run's key. Each send names its session.
    const sends = invoke.mock.calls
      .filter(([method]) => method === "agents.sessions.send")
      .map(([, params]) => params);
    expect(sends.map((p) => [p.sessionId, p.idempotency_key])).toEqual([
      [
        `session:moonsleep-supply-operations:main:loop:${situation.loop_id}`,
        "jobrun-supply-turn-1:child",
      ],
      ["session:moonsleep-supply-operations:main", "jobrun-supply-turn-1"],
    ]);
    expect((sends[0].runContext as Record<string, unknown>).no_effect).toBe(true);
    // Each turn waits its own share of the 40-minute job budget on the shared worker.
    expect(sends.map((p) => p.timeout_ms)).toEqual([300_000, 300_000]);
    expect((sends[0].runContext as Record<string, unknown>).prompt_version).toBe(
      "moonsleep_supply_child_v1",
    );
    const prompt = String(sends[0].message);
    expect(prompt).toContain("Run jobrun-supply-turn-1:child.");
    expect(prompt).toContain("gmail thread thread-gap-1");
    expect(prompt).toContain("moonsleep_supply_operations_inspect");
    expect(prompt).toContain("Please find attached invoice INV-20419");
    const managerPrompt = String(sends[1].message);
    expect(managerPrompt).toContain("Run jobrun-supply-turn-1.");
    expect(managerPrompt).toContain("Your subagent for this loop");
    expect(managerPrompt).toContain("Tyler has given no standing guidance yet.");
    expect(output.child).toMatchObject({
      decision: "needs_tyler",
      summary: expect.stringContaining("INV-20419"),
    });
    expect(output.manager).toMatchObject({ decided: true, guidance_applied: [] });
    // The child session is a child of the manager, same role and model.
    expect(
      sessions.get(`session:moonsleep-supply-operations:main:loop:${situation.loop_id}`),
    ).toMatchObject({
      parent_session_id: "session:moonsleep-supply-operations:main",
      role_config_id: "role-reader-1",
      model_config_id: "model-astra-high",
    });
  });

  it("carries Tyler's standing guidance from the job's configuration into the child and the manager, with no history read", async () => {
    const { ctx, invoke } = turnContext(
      { situation, situation_digest: situationDigest },
      {
        guidance: [
          {
            text: "PO12 ships by fast sea; air only for a small emergency lot.",
            given_at: "2026-09-22T19:00:00Z",
          },
          { text: "  " },
          {
            text: "Always ask Surewal for vessel, voyage and booking or BOL.",
            given_at: "2026-09-22T19:05:00Z",
          },
        ],
        // A marked message in the manager's transcript no longer counts: the config is the channel.
        managerHistory: [
          { role: "user", content: "[guidance] stale transcript line", turn_id: "t-old" },
        ],
      },
    );
    await executeMoonSleepSupplyTurn(ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    const sends = invoke.mock.calls
      .filter(([method]) => method === "agents.sessions.send")
      .map(([, params]) => String(params.message));
    expect(sends).toHaveLength(2);
    for (const prompt of sends) {
      expect(prompt).toContain('(1) "PO12 ships by fast sea; air only for a small emergency lot."');
      expect(prompt).toContain('(2) "Always ask Surewal for vessel, voyage and booking or BOL."');
      expect(prompt).not.toContain("stale transcript line");
    }
    // Only the turns' own sessions are read (their replies); no walk over manager generations.
    const histories = invoke.mock.calls
      .filter(([method]) => method === "agents.sessions.history")
      .map(([, params]) => String(params.session_id));
    expect(histories.every((id) => !id.endsWith(":main:2") && !id.endsWith(":main:3"))).toBe(true);
    // The old guidance read asked for 400 messages per generation; no call asks for that now.
    expect(
      invoke.mock.calls.filter(
        ([method, params]) => method === "agents.sessions.history" && Number(params.limit) === 400,
      ),
    ).toHaveLength(0);
    expect(parseSupplyGuidance([{ text: "a" }, "junk", { text: "b", given_at: 7 }])).toEqual([
      { text: "a", given_at: null },
      { text: "b", given_at: null },
    ]);
  });

  it("keeps a fact's structured value, bounded, with no key named kind (the desk shows vessel, tracking, counts)", () => {
    const normalized = normalizeMoonSleepSupplyEnvelope({
      decision: "facts",
      summary: "Surewal gave the vessel and both tracking numbers for SWRC26010-1.",
      read: [],
      facts: [
        {
          statement: "Vessel and voyage",
          object: "supply_shipment:SWRC26010-SHIPMENT-1",
          field: "vessel_and_voyage",
          old: null,
          new: {
            vessel: "MATSONIA",
            voyage: "076E",
            ...JSON.parse('{"kind":"ocean"}'),
            ["__proto__"]: { polluted: true },
          },
          provenance: recordId,
        },
        {
          statement: "ETD",
          object: "o",
          field: "etd",
          old: "2026-09-28",
          new: "2026-10-02",
          provenance: recordId,
        },
        {
          statement: "Counts",
          object: "place:la",
          field: "counts",
          old: null,
          new: { counts: { Crimson: 61, Inserts: 6608 } },
          provenance: recordId,
        },
      ],
      proposals: [],
      draft: null,
    });
    expect(normalized.facts[0].new).toEqual({ vessel: "MATSONIA", voyage: "076E" });
    // the prototype key was refused, not merged: the value is a plain object with no polluted property
    const vessel = normalized.facts[0].new as Record<string, unknown>;
    expect(Object.getPrototypeOf(vessel)).toBe(Object.prototype);
    expect("polluted" in vessel).toBe(false);
    expect(Object.keys(vessel)).toEqual(["vessel", "voyage"]);
    expect(normalized.facts[1]).toMatchObject({ old: "2026-09-28", new: "2026-10-02" });
    expect(normalized.facts[2].new).toEqual({ counts: { Crimson: 61, Inserts: 6608 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(factValue("  ")).toBeNull();
    expect(factValue(Number.NaN)).toBeNull();
    expect(factValue({ a: { b: { c: { d: 1 } } } })).toEqual({ a: { b: { c: null } } });
    const huge = factValue({
      rows: Array.from({ length: 40 }, (_, i) => ({
        item: `colour ${i}`,
        units: i,
        note: "x".repeat(60),
      })),
    });
    expect(typeof huge).toBe("string");
    expect(String(huge).length).toBeLessThanOrEqual(2_000);
  });

  it("tells the child and the manager when an input is down, and records it on the decision", async () => {
    const note = "Alibaba capture down (login needed), last good capture 2026-09-22T03:50:09Z";
    const { ctx, invoke } = turnContext(
      { situation, situation_digest: situationDigest },
      { inputs: { focus: "inputs", status: "ok", inputs_stalled: ["alibaba"], note } },
    );
    const output = await executeMoonSleepSupplyTurn(ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    const sends = invoke.mock.calls
      .filter(([method]) => method === "agents.sessions.send")
      .map(([, params]) => String(params.message));
    expect(sends).toHaveLength(2);
    for (const prompt of sends) {
      expect(prompt).toContain(`Inputs right now: ${note}.`);
      expect(prompt).toContain("never read their absence as silence");
    }
    expect(output.inputs).toEqual({ read: "ok", stalled: ["alibaba"], note });
    // All current: no line. An unreachable read: no line, the turn still decides.
    const quiet = turnContext({ situation, situation_digest: situationDigest });
    const calm = await executeMoonSleepSupplyTurn(quiet.ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(calm.inputs).toEqual({ read: "ok", stalled: [], note: "" });
    for (const [, params] of quiet.invoke.mock.calls.filter(
      ([m]) => m === "agents.sessions.send",
    )) {
      expect(String(params.message)).not.toContain("Inputs right now");
    }
    const dark = turnContext({ situation, situation_digest: situationDigest }, { inputs: "throw" });
    const unknown = await executeMoonSleepSupplyTurn(dark.ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(unknown).toMatchObject({ ok: true, inputs: { read: "unavailable", stalled: [] } });
    expect(inputsLine({ read: "ok", stalled: ["gmail"], note: "" })).toContain(
      "Inputs right now: gmail down.",
    );
    expect(inputsLine(undefined)).toBe("");
  });

  it("uses the snapshot sealed with the Situation on every attempt, and bounds its own read", async () => {
    const sealedNote =
      "Alibaba capture down (login needed), last good capture 2026-09-22T03:52:39Z";
    const sealed = { ...situation, inputs: { read: "ok", stalled: ["alibaba"], note: sealedNote } };
    const { ctx, invoke } = turnContext(
      { situation: sealed, situation_digest: canonicalJsonSha256(sealed) },
      // A later read would say the capture is back: the sealed snapshot still decides and reports.
      { inputs: { focus: "inputs", status: "ok", inputs_stalled: [], note: "" } },
    );
    const output = await executeMoonSleepSupplyTurn(ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(
      invoke.mock.calls.some(([method]) => method === "moonsleep.supply_operations.inspect"),
    ).toBe(false);
    expect(output.inputs).toEqual({ read: "ok", stalled: ["alibaba"], note: sealedNote });
    for (const [, params] of invoke.mock.calls.filter(([m]) => m === "agents.sessions.send")) {
      expect(String(params.message)).toContain(`Inputs right now: ${sealedNote}.`);
    }
    // A read that never answers is cut at its own deadline: unknown, never a hung job.
    const hung = turnContext({ situation, situation_digest: situationDigest });
    hung.ctx.invoke = (() => new Promise(() => undefined)) as typeof hung.ctx.invoke;
    await expect(readMoonSleepSupplyInputs(hung.ctx, { timeoutMs: 10 })).resolves.toEqual({
      read: "unavailable",
      stalled: [],
      note: "",
    });
  });

  it("never hands the manager a child reply that is not the envelope, and projects only guidance numbers", async () => {
    const { ctx, invoke } = turnContext(
      { situation, situation_digest: situationDigest },
      { reply: "I read the thread. The vessel is delayed to Oct 12. No envelope here." },
    );
    const output = await executeMoonSleepSupplyTurn(ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    // One send only (the child); the reply stays whole as the narrative, undecided.
    expect(invoke.mock.calls.filter(([m]) => m === "agents.sessions.send")).toHaveLength(1);
    expect(output).toMatchObject({ decision: null, manager: null });
    expect(String((output.proposal as Record<string, unknown>).narrative)).toContain("Oct 12");
    expect(String((output.child as Record<string, unknown>).envelope_parse_error)).toContain(
      "not JSON",
    );

    expect(guidanceNumbers([2, "1", { number: 1 }, 9, 0, 2], 3)).toEqual([1, 2]);
    expect(guidanceNumbers("nope", 3)).toEqual([]);
  });

  it("derives the decision from the lists when the model's word disagrees, and keeps the raw word", () => {
    const normalized = normalizeMoonSleepSupplyEnvelope({
      decision: "nothing",
      summary: "Surewal confirms the ETD moved to 10/2.",
      read: [],
      facts: [
        {
          statement: "ETD moved from 9/28 to 10/2",
          object: "supply_shipment:SS-12",
          field: "etd",
          old: "2026-09-28",
          new: "2026-10-02",
          provenance: recordId,
        },
      ],
      proposals: [],
      draft: null,
    });
    expect(normalized.decision).toBe("facts");
    expect(normalized.decision_raw).toBe("nothing");
    expect(normalized.facts).toHaveLength(1);

    const withDraft = normalizeMoonSleepSupplyEnvelope({
      decision: "facts",
      summary: "Rebecca asks which colour to run first.",
      read: [],
      facts: [],
      proposals: [],
      draft: { to: "Rebecca", text: "Sage first, then Ivory." },
    });
    expect(withDraft.decision).toBe("needs_tyler");
    expect(withDraft.draft).toEqual({ to: "Rebecca", text: "Sage first, then Ivory." });

    const quiet = normalizeMoonSleepSupplyEnvelope({
      decision: "NOTHING",
      summary: "A thank-you; nothing changes.",
      read: [{ what: "thread", reference: recordId }],
      facts: [],
      proposals: [],
      draft: null,
    });
    expect(quiet.decision).toBe("nothing");
    expect(quiet.decision_raw).toBeNull();
  });

  it("reports an unparseable reply as a pending proposal without a decision, never as a crash", async () => {
    const { ctx } = turnContext(
      { situation, situation_digest: situationDigest },
      { reply: "I read the thread; the invoice looks fine to pay." },
    );
    const output = await executeMoonSleepSupplyTurn(ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(output.decision).toBeNull();
    const proposal = output.proposal as Record<string, unknown>;
    expect(proposal.envelope).toBeNull();
    expect(String(proposal.envelope_parse_error)).toContain("not JSON");
    expect(proposal.narrative).toBe("I read the thread; the invoice looks fine to pay.");
  });

  it("propagates a failed loop update", async () => {
    const { ctx } = turnContext(
      { situation, situation_digest: situationDigest },
      { reply: "pending", loopFailure: true },
    );
    await expect(
      executeMoonSleepSupplyTurn(ctx, {
        store: fakeStore().store,
        wait: async () => undefined,
      }),
    ).rejects.toThrow("graph unavailable");
  });

  it("refuses a Situation whose digest does not match its payload", async () => {
    const { ctx } = turnContext({
      situation: { ...situation, supplier: "surewal" },
      situation_digest: situationDigest,
    });
    await expect(
      executeMoonSleepSupplyTurn(ctx, { store: fakeStore().store, wait: async () => undefined }),
    ).rejects.toThrow("digest does not match");
  });

  it("parses the last fenced json block and names missing envelope fields", () => {
    expect(parseMoonSleepSupplyTurnEnvelope("no json here").error).toContain("not JSON");
    expect(
      parseMoonSleepSupplyTurnEnvelope('```json\n{"decision":"nothing","summary":"x"}\n```').error,
    ).toContain("missing read, facts, proposals, draft");
    // A needs_tyler reply whose proposals is an object is malformed, never "nothing".
    expect(
      parseMoonSleepSupplyTurnEnvelope(
        '```json\n{"decision":"needs_tyler","summary":"s","read":[],"facts":[],"proposals":{"kind":"pay"},"draft":null}\n```',
      ).error,
    ).toContain("proposals must be arrays");
    expect(
      parseMoonSleepSupplyTurnEnvelope(
        '```json\n{"decision":"nothing","summary":"s","read":[],"facts":[],"proposals":[],"draft":[1]}\n```',
      ).error,
    ).toContain("draft must be");
    const parsed = parseMoonSleepSupplyTurnEnvelope(
      '```json\n{"decision":"x"}\n```\nthen\n```json\n{"decision":"nothing","summary":"s","read":[],"facts":[],"proposals":[],"draft":null}\n```',
    );
    expect(parsed.error).toBeNull();
    expect(parsed.envelope).toMatchObject({ decision: "nothing", summary: "s" });
  });

  it("yields to a newer queued message of the same loop, and the closing turn decides for the burst", async () => {
    const newerRecordId = `record_${"d".repeat(64)}`;
    const newerSituation = {
      ...situation,
      triggering_record_id: newerRecordId,
      thread_records: [
        {
          record_id: newerRecordId,
          timestamp: 1_758_100_060_000,
          sender: "ar@greatampack.com",
          speaker: "ar",
          direction: "inbound",
          subject: "",
          excerpt: "Also, can you confirm the delivery address?",
          attachments: [],
          attachment_count: 0,
        },
        ...situation.thread_records,
      ],
    };
    const queuedNewer = burstRun(
      "jobrun-supply-turn-2",
      "queued",
      newerSituation,
      "2026-09-18T16:00:01.000Z",
    );
    // The older run sees the newer one queued behind it and yields without a model call.
    const older = turnContext(
      { situation, situation_digest: situationDigest },
      { runs: { queued: [queuedNewer] } },
    );
    const yielded = await executeMoonSleepSupplyTurn(older.ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(yielded).toMatchObject({
      ok: true,
      decision: "superseded",
      superseded_by_run_id: "jobrun-supply-turn-2",
      superseded_by_record_id: newerRecordId,
      agent_turn_ids: [],
      proposal: { status: "superseded", decision: "superseded" },
    });
    expect(String((yielded.proposal as Record<string, unknown>).summary)).toContain(
      "can you confirm the delivery address?",
    );
    expect(older.invoke.mock.calls.some(([method]) => method === "agents.sessions.send")).toBe(
      false,
    );
    expect(older.invoke.mock.calls.some(([method]) => String(method).startsWith("facets."))).toBe(
      false,
    );

    // The closing run: nothing newer queued; the loop's history holds the run that yielded (read
    // from its own sealed Situation), an older decided run that stops the scan, and another loop.
    const closing = turnContext(
      { situation: newerSituation, situation_digest: canonicalJsonSha256(newerSituation) },
      {
        runs: {
          queued: [],
          completed: [
            burstRun("jobrun-supply-turn-0", "completed", situation, "2026-09-18T16:00:00.000Z", {
              decision: "superseded",
              superseded_by_run_id: "jobrun-supply-turn-1",
              triggering_record_id: recordId,
            }),
            burstRun(
              "jobrun-other-loop",
              "completed",
              { ...situation, loop_id: "loop_" + "2".repeat(40) },
              "2026-09-18T15:59:00.000Z",
              { decision: "superseded" },
            ),
            burstRun(
              "jobrun-decided-before",
              "completed",
              { ...situation, triggering_record_id: earlierRecordId },
              "2026-09-18T15:00:00.000Z",
              { decision: "nothing" },
            ),
            burstRun(
              "jobrun-ancient-yield",
              "completed",
              { ...situation, triggering_record_id: earlierRecordId },
              "2026-09-18T14:00:00.000Z",
              { decision: "superseded" },
            ),
          ],
        },
      },
    );
    const decided = await executeMoonSleepSupplyTurn(closing.ctx, {
      store: fakeStore().store,
      wait: async () => undefined,
    });
    expect(decided).toMatchObject({ decision: "needs_tyler", burst_folded_record_ids: [recordId] });
    const sent = closing.invoke.mock.calls.find(([method]) => method === "agents.sessions.send")!;
    const prompt = String(sent[1].message);
    expect(prompt).toContain("This message closes a burst: 1 earlier message(s)");
    expect(prompt).toContain('ar: "Please find attached invoice INV-20419, due on receipt."');
    expect(prompt).toContain("Decide for all of them together");
    // 2026-09-23: a folded message's PDF went unread; the burst names each folded file to open.
    expect(prompt).toContain(`record_id ${recordId}, attachment_id alibaba:attachment:a1]`);
    expect(prompt).toContain("Their files are evidence like the triggering message's");
    const managerSent = closing.invoke.mock.calls.filter(
      ([method]) => method === "agents.sessions.send",
    );
    expect(String(managerSent.at(-1)![1].message)).toContain("attachment_id alibaba:attachment:a1");
  });

  it("names a folded message's unlisted files instead of dropping them", () => {
    // Codex on #917: a folded message's fifth file vanished without a word.
    const five = Array.from({ length: 5 }, (_, index) => ({
      id: `alibaba:attachment:f${index}`,
      record_id: `record_${String(index).repeat(64)}`,
      filename: `sheet-${index}.pdf`,
      content_type: "application/pdf",
    }));
    const prompt = buildMoonSleepSupplyTurnPrompt({
      situation,
      situation_digest: situationDigest,
      run_id: "jobrun-x",
      burst: [
        {
          record_id: earlierRecordId,
          timestamp: 1,
          speaker: "rebecca",
          excerpt: "schedules attached",
          attachments: five.slice(0, 4),
          attachment_count: 5,
        },
      ],
    });
    expect(prompt).toContain("5 files, 4 listed here; the rest are unread and count as unknown");
    expect(prompt).toContain(`focus=attachment record_id=${earlierRecordId} lists them`);
    expect(prompt).toContain("attachment_id alibaba:attachment:f3");
    expect(prompt).not.toContain("attachment_id alibaba:attachment:f4");
  });

  it("folds a whole chain (A yielded to B, B yielded to C) into C, and pages through the queue", async () => {
    const at = (ms: number, id: string, excerpt: string) => ({
      ...situation,
      triggering_record_id: id,
      thread_records: [
        {
          record_id: id,
          timestamp: ms,
          sender: "ar@greatampack.com",
          speaker: "ar",
          direction: "inbound",
          subject: "",
          excerpt,
          attachments: [],
          attachment_count: 0,
        },
      ],
    });
    const a = at(1_758_100_000_000, `record_${"a".repeat(64)}`, "first");
    const b = at(1_758_100_010_000, `record_${"b".repeat(64)}`, "second");
    const c = at(1_758_100_020_000, `record_${"c".repeat(64)}`, "third");
    const completed = [
      burstRun("jobrun-b", "completed", b, "2026-09-18T16:00:01.000Z", {
        decision: "superseded",
        superseded_by_run_id: "jobrun-supply-turn-1",
      }),
      burstRun("jobrun-a", "completed", a, "2026-09-18T16:00:00.000Z", {
        decision: "superseded",
        superseded_by_run_id: "jobrun-b",
      }),
    ];
    const { ctx } = turnContext(
      { situation: c, situation_digest: canonicalJsonSha256(c) },
      { runs: { queued: [], completed } },
    );
    expect(await resolveSupplyBurst(ctx, c)).toEqual({
      superseded_by: null,
      folded: [
        {
          record_id: a.triggering_record_id,
          timestamp: 1_758_100_000_000,
          speaker: "ar",
          excerpt: "first",
        },
        {
          record_id: b.triggering_record_id,
          timestamp: 1_758_100_010_000,
          speaker: "ar",
          excerpt: "second",
        },
      ],
    });
    // A newer same-loop run on the second page of the queue is still seen.
    const filler = Array.from({ length: 100 }, (_, index) =>
      burstRun(
        `jobrun-filler-${index}`,
        "queued",
        { ...situation, loop_id: "loop_" + "9".repeat(40) },
        "2026-09-18T16:10:00.000Z",
      ),
    );
    const paged = turnContext(
      { situation: a, situation_digest: canonicalJsonSha256(a) },
      {
        runs: {
          queued: filler,
          "queued:page2": [burstRun("jobrun-c", "queued", c, "2026-09-18T16:00:02.000Z")],
        },
      },
    );
    expect((await resolveSupplyBurst(paged.ctx, a)).superseded_by).toMatchObject({
      run_id: "jobrun-c",
    });
  });

  it("orders equal timestamps by enqueue time and never yields to another loop, itself, or an older message", async () => {
    const otherLoop = { ...situation, loop_id: "loop_" + "2".repeat(40) };
    const olderOwn = { ...situation, triggering_record_id: earlierRecordId };
    const sameInstant = {
      ...situation,
      triggering_record_id: `record_${"e".repeat(64)}`,
      thread_records: [{ ...situation.thread_records[0], record_id: `record_${"e".repeat(64)}` }],
    };
    const queued = [
      burstRun("jobrun-supply-turn-1", "queued", situation, "2026-09-18T16:00:00.000Z"),
      burstRun("jobrun-other-loop", "queued", otherLoop, "2026-09-18T16:00:02.000Z"),
      burstRun("jobrun-older", "queued", olderOwn, "2026-09-18T16:00:02.000Z"),
    ];
    const { ctx } = turnContext(
      { situation, situation_digest: situationDigest },
      { runs: { queued } },
    );
    expect(await resolveSupplyBurst(ctx, situation)).toEqual({ superseded_by: null, folded: [] });
    // Same message timestamp, enqueued later: it is the newer one.
    const tie = turnContext(
      { situation, situation_digest: situationDigest },
      {
        runs: {
          queued: [
            ...queued,
            burstRun("jobrun-tie", "queued", sameInstant, "2026-09-18T16:00:05.000Z"),
          ],
        },
      },
    );
    expect((await resolveSupplyBurst(tie.ctx, situation)).superseded_by).toMatchObject({
      run_id: "jobrun-tie",
    });
    // Enqueued earlier than this run with the same timestamp: older, so this run decides.
    const earlierTie = turnContext(
      { situation, situation_digest: situationDigest },
      {
        runs: {
          queued: [burstRun("jobrun-tie", "queued", sameInstant, "2025-01-01T00:00:00.000Z")],
        },
      },
    );
    expect(await resolveSupplyBurst(earlierTie.ctx, situation)).toEqual({
      superseded_by: null,
      folded: [],
    });
  });

  it("fails a reply whose every read came back unavailable instead of recording a decision", async () => {
    const junk = [
      "```json",
      JSON.stringify({
        decision: "nothing",
        summary: "Surewal wrote; the evidence slices were unavailable.",
        read: [
          { what: "thread", reference: "unavailable: Unauthorized" },
          { what: "control tower", reference: "Unauthorized" },
        ],
        facts: [],
        proposals: [],
        draft: null,
      }),
      "```",
    ].join("\n");
    const { ctx, invoke } = turnContext(
      { situation, situation_digest: situationDigest },
      { reply: junk },
    );
    await expect(
      executeMoonSleepSupplyTurn(ctx, { store: fakeStore().store, wait: async () => undefined }),
    ).rejects.toThrow(/read no evidence: all 2 reads came back unavailable/u);
    // Nothing went on the loop: the message stays undecided.
    expect(invoke.mock.calls.some(([method]) => String(method).startsWith("facets."))).toBe(false);

    expect(everySupplyReadUnavailable([])).toBe(false);
    expect(
      everySupplyReadUnavailable([
        { what: "thread", reference: "alibaba:$2$1@icbu" },
        { what: "policy", reference: "unavailable: no policy store" },
      ]),
    ).toBe(false);
  });
});

it("reads historical proposal envelopes while using the desk proposal_type for new readings", () => {
  const old = JSON.parse('{"proposals":[{"kind":"pay","summary":"Invoice"}]}');
  const current = { proposals: [{ proposal_type: "pay", summary: "Invoice" }] };
  expect(normalizeMoonSleepSupplyEnvelope(old)).toEqual(normalizeMoonSleepSupplyEnvelope(current));
});
