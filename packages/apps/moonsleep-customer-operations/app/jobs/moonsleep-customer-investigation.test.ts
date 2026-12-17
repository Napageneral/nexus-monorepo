import execute from "./index.js";
import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { findMoonSleepCustomerDraftHedge } from "./moonsleep-customer-investigation-contract.js";
import {
  MOONSLEEP_CUSTOMER_INVESTIGATION_RUNTIME_METHOD_ALLOWLIST,
  buildMoonSleepCustomerInvestigationInput,
  buildMoonSleepCustomerInvestigationPrompt,
  executeMoonSleepCustomerInvestigation,
  findMoonSleepCustomerTurnReply,
  normalizeCustomerDraftLinks,
  trackingLinksAsNumbers,
} from "./moonsleep-customer-investigation.js";

/**
 * The Request side of the turn as the job sees it over the attempt bridge: a queued send, the
 * transcript growing by one turn, and the run probe. Nothing here executes a model.
 */
const CHILD_SESSION_ID = "session:child-investigator-1";
const CHILD_RUN_ID = "jobrun-customer-1:dispatch-1";
/** A child an earlier attempt of this run dispatched (its turn run's request id names the run). */
const REATTACH_REQUEST_ID = "work-worker:jobrun-customer-1:agents.dispatch:reattach-1";
const EMPTY_CHILD_SESSION_ID = "session:child-investigator-empty";
const SECOND_CHILD_SESSION_ID = "session:child-investigator-2";
const SECOND_CHILD_RUN_ID = "jobrun-customer-1:dispatch-2";

function fakeSessionRuntime(
  options: {
    reply?: string | null;
    replyAfterPolls?: number;
    waitStatus?: { status: string; error?: string };
    turnRuns?: Record<string, unknown>[];
    /** manager_child mode: what the investigator child answers, and how its dispatch was executed. */
    child?: {
      findings: string;
      execution?: "worker" | "inprocess";
      waitError?: string;
      /** The run ids whose request reads errored; every child's when unset. */
      waitErrorFor?: string[];
    };
    /** One reply per manager turn, in order (a second pass sends a second turn); `reply` is the single-turn form. */
    replies?: string[];
    /** What the second-pass child answers (the first child answers `child.findings`). */
    secondChildFindings?: string;
  } = {},
) {
  const transcript: Record<string, unknown>[] = [
    {
      role: "user",
      content: [{ type: "text", text: "earlier question" }],
      timestamp: 1,
      __nexus: { turn_id: "turn-earlier" },
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "earlier answer" }],
      timestamp: 2,
      __nexus: { turn_id: "turn-earlier", message_id: "message-earlier" },
    },
  ];
  const sends: Record<string, unknown>[] = [];
  const dispatches: Record<string, unknown>[] = [];
  let polls = 0;
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    if (method === "agents.dispatch") {
      dispatches.push(params);
      const inprocess = options.child?.execution === "inprocess";
      const second = dispatches.length >= 2;
      return {
        status: inprocess ? "ok" : "queued",
        session_id: second ? SECOND_CHILD_SESSION_ID : CHILD_SESSION_ID,
        run_id: second ? SECOND_CHILD_RUN_ID : CHILD_RUN_ID,
        text: String(params.task),
        execution: inprocess ? "inprocess" : "worker",
      };
    }
    if (method === "agents.sessions.history" && params.session_id === SECOND_CHILD_SESSION_ID) {
      return {
        session_id: SECOND_CHILD_SESSION_ID,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: typeof dispatches[1]?.task === "string" ? dispatches[1].task : "",
              },
            ],
            timestamp: 20,
            __nexus: { turn_id: "turn-child-2" },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: options.secondChildFindings ?? "" }],
            timestamp: 21,
            __nexus: { turn_id: "turn-child-2", message_id: "message-child-2" },
          },
        ],
        history: [],
      };
    }
    if (method === "agents.sessions.history" && params.session_id === EMPTY_CHILD_SESSION_ID) {
      return { session_id: EMPTY_CHILD_SESSION_ID, messages: [], history: [] };
    }
    if (method === "agents.sessions.history" && params.session_id === CHILD_SESSION_ID) {
      return {
        session_id: CHILD_SESSION_ID,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: typeof dispatches[0]?.task === "string" ? dispatches[0].task : "",
              },
            ],
            timestamp: 10,
            __nexus: { turn_id: "turn-child-1" },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: options.child?.findings ?? "" }],
            timestamp: 11,
            __nexus: { turn_id: "turn-child-1", message_id: "message-child-1" },
          },
        ],
        history: [],
      };
    }
    if (
      method === "agents.wait" &&
      (params.runId === CHILD_RUN_ID ||
        params.runId === REATTACH_REQUEST_ID ||
        params.runId === SECOND_CHILD_RUN_ID)
    ) {
      const errored =
        options.child?.waitError &&
        (!options.child.waitErrorFor || options.child.waitErrorFor.includes(String(params.runId)));
      return errored
        ? { runId: params.runId, status: "error", error: options.child?.waitError }
        : { runId: params.runId, status: "ok" };
    }
    if (method === "agents.sessions.send") {
      sends.push(params);
      const turnNumber = sends.length;
      transcript.push({
        role: "user",
        content: [{ type: "text", text: String(params.message) }],
        timestamp: 1 + turnNumber * 2,
        __nexus: { turn_id: `turn-customer-${turnNumber}` },
      });
      return {
        status: "queued",
        session_id: params.sessionId,
        request_id: params.idempotency_key,
      };
    }
    if (method === "agents.sessions.history") {
      if (sends.length > 0) {
        polls += 1;
        const turnNumber = sends.length;
        const replyText = options.replies
          ? (options.replies[turnNumber - 1] ?? null)
          : options.reply;
        if (replyText !== null && polls >= (options.replyAfterPolls ?? 1)) {
          const replied = transcript.some(
            (message) => message.role === "assistant" && message.timestamp === 2 + turnNumber * 2,
          );
          if (!replied) {
            transcript.push({
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: replyText ?? "Proposed response and next action",
                },
              ],
              timestamp: 2 + turnNumber * 2,
              __nexus: {
                turn_id: `turn-customer-${turnNumber}`,
                message_id: `message-customer-${turnNumber}`,
              },
            });
          }
        }
      }
      return {
        session_id: params.session_id,
        messages: [...transcript],
        history: [],
      };
    }
    if (method === "agents.wait") {
      return {
        runId: params.runId,
        ...(options.waitStatus ?? { status: "timeout" }),
      };
    }
    if (method === "jobs.list") {
      // The investigation resolves the agent-turn definition before it scans completed turn runs.
      return { jobs: [{ id: "jobdef-agent-turn", name: "internal.agent-turn.execute" }] };
    }
    if (method === "jobs.runs.list") {
      const runs = options.turnRuns ?? [];
      const status = typeof params.status === "string" ? params.status : null;
      return { runs: status ? runs.filter((run) => run.status === status) : runs };
    }
    if (method === "jobs.runs.get") {
      const run = (options.turnRuns ?? []).find((entry) => entry.id === params.id) ?? null;
      return { run };
    }
    throw new Error(`unexpected runtime method ${method}`);
  });
  return { invoke, transcript, sends, dispatches };
}

const noWait = async () => {};

const logicalMessageId = `logical_email_${"a".repeat(64)}`;
const recordId = `record_${"b".repeat(64)}`;
const communicationStreamId = `email_stream_${"c".repeat(64)}`;
const situation = {
  customer: { entity_id: "entity-customer-1" },
  triggering_logical_message: {
    logical_message_id: logicalMessageId,
    direction: "inbound",
    live: true,
    source_record_ids: [recordId],
  },
  communication_stream_id: communicationStreamId,
  channel: {
    platform: "gmail",
    connection_id: "gmail-connection-1",
    thread_id: "thread-1",
  },
  thread_source_record_ids: [recordId],
  previous_agent_run_id: null,
  operating_brief: {
    status: "unavailable",
    reason: "No operating brief has been published.",
  },
  related_orders: [],
  affected_loops: [],
  affected_commitments: [],
};
function context(
  input: Record<string, unknown> = {},
  invoke: JobScriptContext["invoke"] = vi.fn(),
  config: Record<string, unknown> = {},
): JobScriptContext {
  return {
    job: {
      id: "customer-investigation",
      name: "customer-investigation",
      description: null,
      config: {
        agent_entity_id: "entity-customer-operations-agent",
        workspace_id: "workspace-moonsleep-customer-operations",
        workspace_dir: "/workspace/moonsleep-customer-operations",
        role_config_id: "role-investigator-1",
        model_config_id: "model-astra-high-1",
        second_pass: true,
        ...config,
      },
    },
    run: {
      id: "jobrun-customer-1",
      trigger_source: "logical_message.accepted",
      created_at: new Date(0).toISOString(),
    },
    execution: {} as JobScriptContext["execution"],
    abortSignal: new AbortController().signal,
    input: {
      no_effect: true,
      live: true,
      direction: "inbound",
      logical_message_id: logicalMessageId,
      customer_entity_id: "entity-customer-1",
      record_id: recordId,
      situation,
      situation_digest: canonicalJsonSha256(situation),
      evidence_cutoff: "2026-09-01T03:00:00.000Z",
      ...input,
    },
    invoke,
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: new Date(0),
  };
}

describe("findMoonSleepCustomerDraftHedge", () => {
  it("catches the checking/verifying/get-back phrasings and leaves factual drafts alone", () => {
    // The three hedged drafts from the 2026-09-07 acceptance rerun, and Tyler's own replies.
    const hedged = [
      "I'm checking the shipping arrangements because the current status doesn't match the plan.",
      "I’m checking the latest timing for yellow because the current estimate differs from the update I sent you.",
      "I'm checking that Annabel's delivery address is recorded as 319 E 8th St.",
      "We're checking whether any part has been labelled and will update you once that is confirmed.",
      "I'll get back to you as soon as I hear back from the warehouse.",
      "We will confirm the pickup date and let you know.",
    ];
    for (const draft of hedged) {
      expect(findMoonSleepCustomerDraftHedge(draft), draft).not.toBeNull();
    }
    const factual = [
      "Done. I've switched your cover from Sky Blue to Soft Lilac and marked your order priority.",
      "Could you check with the nearest apartment office first? If it hasn't turned up by Wednesday, reply here and I'll get a replacement moving for you.",
      "I'll email you a prepaid UPS return label for it. I'll still pass along anything USPS finds on the original.",
      "Your Champagne pillow is packed and labeled at our California facility; UPS picks up today or tomorrow.",
      "If you'd rather have the Deep Plum cover sent ahead now, just say so and I'll ship it in two parts.",
    ];
    for (const draft of factual) {
      expect(findMoonSleepCustomerDraftHedge(draft), draft).toBeNull();
    }
    expect(findMoonSleepCustomerDraftHedge(null)).toBeNull();
    expect(findMoonSleepCustomerDraftHedge("   ")).toBeNull();
  });
});

describe("MoonSleep no-effect customer investigation", () => {
  it("refuses a Situation that inlines Records instead of referencing them", async () => {
    const inlined = { ...situation, source_records: [{ id: recordId }] };
    await expect(
      executeMoonSleepCustomerInvestigation(
        context({
          situation: inlined,
          situation_digest: canonicalJsonSha256(inlined),
        }),
        {},
      ),
    ).rejects.toMatchObject({
      message: "customer investigation Situation must reference evidence, not inline Records or history",
      retryable: false,
    });
  });

  it("refuses to seal a Situation before customer resolution or trigger coverage", () => {
    const base = {
      customer: { entity_id: "entity-customer-1" },
      logical_message_id: logicalMessageId,
      triggering_record_id: recordId,
      source_record_ids: [recordId],
      evidence_cutoff: "2026-09-01T03:00:00.000Z",
      communication_stream_id: communicationStreamId,
      channel: { platform: "gmail", connection_id: null, thread_id: null },
      thread_source_record_ids: [recordId],
      previous_agent_run_id: null,
      operating_brief: { status: "unavailable" as const, reason: "none" },
    };

    expect(() =>
      buildMoonSleepCustomerInvestigationInput({
        ...base,
        customer: {},
      }),
    ).toThrow("customer_entity_id");
    expect(() =>
      buildMoonSleepCustomerInvestigationInput({
        ...base,
        source_record_ids: [],
      }),
    ).toThrow("does not contain its live inbound trigger");
  });
});

describe("MoonSleep customer investigation prompt v8", () => {
  const loopId = `loop_${"d".repeat(40)}`;
  const sealed = buildMoonSleepCustomerInvestigationInput({
    customer: { entity_id: "entity-customer-1" },
    counterparty_class: "partner",
    loop_id: loopId,
    logical_message_id: logicalMessageId,
    triggering_record_id: recordId,
    source_record_ids: [recordId],
    communication_stream_id: communicationStreamId,
    channel: {
      platform: "gmail",
      connection_id: "gmail-connection-1",
      thread_id: "thread-1",
    },
    thread_source_record_ids: [recordId],
    previous_agent_run_id: null,
    operating_brief: { status: "ok", revision: "record_brief_1" },
    related_orders: [
      { order_reference: "#12345" },
      { order_reference: "#12346" },
      { order_id: "order-without-a-reference" },
    ],
    affected_loops: [{ loop_id: loopId, ball: "us", counterparty_class: "partner" }],
    affected_commitments: [],
    evidence_cutoff: "2026-09-01T03:00:00.000Z",
  });

  it("says Tyler is on the thread once Casey handed a conversation from her mailbox to him (CS-P47, 2026-09-23)", () => {
    const handed = (mailboxes: string[], connection = "casey@moonsleep.co") =>
      buildMoonSleepCustomerInvestigationPrompt({
        ...sealed,
        situation: {
          ...sealed.situation,
          channel: { platform: "gmail", connection_id: connection, thread_id: "thread-1" },
          affected_loops: [{ loop_id: loopId, ball: "us", mailboxes }],
        },
        run_id: "jobrun-customer-3",
      });
    expect(handed(["casey@moonsleep.co", "tyler@moonsleep.co"])).toContain(
      "arrived in casey@moonsleep.co with Tyler on the thread (Casey handed it to him: reply as Tyler),",
    );
    // Casey-only, and a conversation that arrived in Tyler's own mailbox, say nothing more.
    expect(handed(["casey@moonsleep.co"])).toContain("arrived in casey@moonsleep.co, loop");
    expect(handed(["casey@moonsleep.co", "tyler@moonsleep.co"], "tyler@moonsleep.co")).toContain(
      "arrived in tyler@moonsleep.co, loop",
    );
    // A hand-off read from the thread itself, before the loop's mailboxes knew it.
    const fromThread = buildMoonSleepCustomerInvestigationPrompt({
      ...sealed,
      situation: {
        ...sealed.situation,
        channel: {
          platform: "gmail",
          connection_id: "casey@moonsleep.co",
          thread_id: "thread-1",
          handed_to: "tyler@moonsleep.co",
        },
        affected_loops: [{ loop_id: loopId, ball: "them", mailboxes: ["casey@moonsleep.co"] }],
      },
      run_id: "jobrun-customer-4",
    });
    expect(fromThread).toContain("arrived in casey@moonsleep.co with Tyler on the thread");
  });
});

describe("MoonSleep customer investigation replay", () => {
  const store = {
    listAgentSessions: async () => [],
    listAgentSessionMessages: async () => [],
    upsertAgentSession: async () => undefined,
  };
  it("waits on the turn an earlier attempt admitted when the re-send is refused as a payload mismatch", async () => {
    // Attempt 1 admitted the turn keyed by this run just before a roll; attempt 2 prepares a
    // different input (the session moved on) and the send answers idempotency_key_payload_mismatch.
    const session = fakeSessionRuntime({
      turnRuns: [
        {
          id: "jobrun-turn-attempt-1",
          status: "running",
          input_json: JSON.stringify({
            request_id: "jobrun-customer-1",
            session_id: "session:moonsleep-customer-operations:main",
          }),
        },
      ],
    });
    const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
      const result = await session.invoke(method, params);
      if (method === "agents.sessions.send") {
        throw new Error(
          "idempotency_key_payload_mismatch [Request unreachable for 58068ms; replayed 15x]",
        );
      }
      return result;
    });
    const result = await executeMoonSleepCustomerInvestigation(context({}, invoke), {
      store,
      wait: noWait,
    });
    expect(result).toMatchObject({
      ok: true,
      agent_turn_request_id: "jobrun-customer-1",
      agent_turn_ids: ["turn-customer-1"],
      agent_turn_message_id: "message-customer-1",
    });
    // One send, refused; the existing run was found among the running turn runs; no second key.
    expect(session.sends).toHaveLength(1);
    expect(session.sends[0]?.idempotency_key).toBe("jobrun-customer-1");
    const runScans = invoke.mock.calls.filter((call) => call[0] === "jobs.runs.list");
    expect(runScans[0]?.[1]).toMatchObject({
      job_definition_id: "jobdef-agent-turn",
      status: "running",
    });
  });

  it("keeps waiting when the request probe reads errored but the turn run is still live", async () => {
    // A worker roll marks the request "cli run cancelled" while the turn's job run is released for
    // retry; the retry answers, and the investigation must bind that answer, not fail.
    const session = fakeSessionRuntime({
      waitStatus: { status: "error", error: "cli run cancelled: codex-cli" },
      replyAfterPolls: 2,
      turnRuns: [
        {
          id: "jobrun-turn-retrying",
          status: "queued",
          input_json: JSON.stringify({ request_id: "jobrun-customer-1" }),
        },
      ],
    });
    const result = await executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
      store,
      wait: noWait,
    });
    expect(result).toMatchObject({
      ok: true,
      agent_turn_request_id: "jobrun-customer-1",
      agent_turn_message_id: "message-customer-1",
    });
    expect(session.sends).toHaveLength(1);
  });

  it("re-attaches a retried attempt to the child an earlier attempt dispatched", async () => {
    const findings =
      "```json\n" +
      JSON.stringify({
        customer_need: "an update on #22693",
        current_truth: "t",
        unknown_or_contradictory: "u",
        order_facts: [],
        policy_rules_read: [],
        thread_summary: "s",
        evidence_references: [],
      }) +
      "\n```";
    const session = fakeSessionRuntime({
      child: { findings },
      turnRuns: [
        {
          id: "jobrun_child_live",
          status: "running",
          input_json: JSON.stringify({
            request_id: REATTACH_REQUEST_ID,
            session_id: CHILD_SESSION_ID,
          }),
        },
      ],
    });
    const result = await executeMoonSleepCustomerInvestigation(
      context({}, session.invoke, { investigation_mode: "manager_child" }),
      { store, wait: noWait },
    );
    // No second child: the job waits on the live one and reads its session.
    expect(session.dispatches).toHaveLength(0);
    expect(result).toMatchObject({
      ok: true,
      child: {
        session_id: CHILD_SESSION_ID,
        run_id: REATTACH_REQUEST_ID,
        reattached: true,
        findings: expect.objectContaining({ customer_need: "an update on #22693" }),
      },
    });
    const waits = session.invoke.mock.calls.filter((call) => call[0] === "agents.wait");
    // A short probe: each agents.wait holds one of the runtime's ten background admission slots.
    expect(waits[0]?.[1]).toMatchObject({ runId: REATTACH_REQUEST_ID, timeoutMs: 2_000 });
  });

  it("follows a re-attached child whose request a roll marked errored until its retried run completes", async () => {
    const findings =
      "```json\n" +
      JSON.stringify({
        customer_need: "an update on #22693",
        current_truth: "t",
        unknown_or_contradictory: "u",
        order_facts: [],
        policy_rules_read: [],
        thread_summary: "s",
        evidence_references: [],
      }) +
      "\n```";
    const childRun: Record<string, unknown> = {
      id: "jobrun_child_retried",
      status: "running",
      input_json: JSON.stringify({ request_id: REATTACH_REQUEST_ID, session_id: CHILD_SESSION_ID }),
    };
    const session = fakeSessionRuntime({
      child: { findings, waitError: "cli run cancelled" },
      turnRuns: [childRun],
    });
    let waits = 0;
    const result = await executeMoonSleepCustomerInvestigation(
      context({}, session.invoke, { investigation_mode: "manager_child" }),
      {
        store,
        wait: async () => {
          // The retried turn answers after two follow polls (2026-09-22 19:01Z → 19:03Z).
          waits += 1;
          if (waits === 2) {
            childRun.status = "completed";
          }
        },
      },
    );
    expect(session.dispatches).toHaveLength(0);
    expect(result).toMatchObject({
      ok: true,
      child: {
        session_id: CHILD_SESSION_ID,
        run_id: REATTACH_REQUEST_ID,
        reattached: true,
        findings: expect.objectContaining({ customer_need: "an update on #22693" }),
      },
    });
    // One probe of the request; after it reads errored the job follows the turn run instead.
    const probes = session.invoke.mock.calls.filter((call) => call[0] === "agents.wait");
    expect(probes).toHaveLength(1);
  });

  it("carries Tyler's standing guidance from the manager session into the child task and the manager turn", async () => {
    const findings =
      "```json\n" +
      JSON.stringify({
        customer_need: "n",
        current_truth: "t",
        unknown_or_contradictory: "u",
        order_facts: [],
        policy_rules_read: [],
        thread_summary: "s",
        evidence_references: [],
      }) +
      "\n```";
    const session = fakeSessionRuntime({ child: { findings } });
    const result = await executeMoonSleepCustomerInvestigation(
      context({}, session.invoke, {
        investigation_mode: "manager_child",
        // Guidance comes from the job's configuration (the operator's `guide` writes it).
        guidance: [
          {
            text: "Never promise a date the approved table does not show.",
            given_at: "2026-09-21T21:00:00Z",
          },
          { text: "  Thanks-only replies   end the thread. ", given_at: null },
          { text: "   " },
        ],
      }),
      { store, wait: noWait },
    );
    expect(result).toMatchObject({ ok: true, guidance_count: 2 });
    const line =
      "Tyler's standing guidance, oldest first, binds every decision and every read: (1) Never promise a date the approved table does not show. (2) Thanks-only replies end the thread.";
    expect(String(session.dispatches[0]?.task)).toContain(line);
    expect(String(session.sends[0]?.message)).toContain(line);
  });

  it("keeps proposed promises on the draft without turning the inbound record into an accepted duty", async () => {
    const promise = {
      statement: "We will arrange a replacement by Friday.",
      due_at: "2026-09-04T12:00:00Z",
    };
    const session = fakeSessionRuntime({
      reply: [
        "```json",
        JSON.stringify({
          triage: "where_is_my_order",
          customer_need: "A replacement",
          current_truth: "No replacement has been arranged",
          proposed_response: { send: false, draft: promise.statement },
          commitments: [promise],
          approval_items: [{ summary: "Review the replacement" }],
          evidence_references: [recordId],
        }),
        "```",
      ].join("\n"),
    });
    const loopSituation = {
      ...situation,
      loop_id: "loop-1",
      loop_evidence: { record_id: recordId, payload_sha256: "a".repeat(64), direction: "inbound" },
    };
    const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
      switch (method) {
        case "graph.configurations.register":
          return {};
        case "facets.attachments.get":
          return {
            attachment: {
              id: params.id,
              subject_id: String(params.id).slice(0, -6),
              subject_class: "nex.loop",
              facet_definition_id: "moonsleep.customer_operations.loop_state",
              definition_version: 1,
              domain_scope: "moonsleep.customer_operations",
              attachment_slot: "state",
              revision: 3,
              lifecycle_state: "active",
              values: { state: "open", ball: "us" },
            },
          };
        case "facets.attachments.revise":
          return { attachment: { ...params, revision: 4 } };
        default:
          return session.invoke(method, params);
      }
    });
    const result = await executeMoonSleepCustomerInvestigation(
      context(
        { situation: loopSituation, situation_digest: canonicalJsonSha256(loopSituation) },
        invoke,
      ),
      { store, wait: noWait },
    );
    // Recorded with this fixture against Nex 9c36fb02f7dc, including the loop write.
    // NX-P17 changes the requested approval discriminator to vector (+2 prompt bytes).
    expect(result.prompt_bytes).toBe(7245 + 2);
    expect(result.proposal_sha256).toBe(
      "8b1d4e03690e2367de4756e483ac28a96be3eb263858559701a09b2896c6f638",
    );
    expect(result.situation_digest).toBe(
      "613baaf9f30a0185a9984878e5c2c6f7d5e3cb16dd21c403968abf895f6941c1",
    );
    expect(canonicalJsonSha256({ ...result, prompt_bytes: undefined })).toBe(
      "041fc220e6f65c4b5c89d87d56fc3128d3dd331bef79d629a1a95e7640f2862b",
    );
    const graphCalls = invoke.mock.calls.filter(
      ([method]) => method.startsWith("facets.") || method.startsWith("graph."),
    );
    expect(canonicalJsonSha256(graphCalls)).toBe(
      "9c057ba0ec0b39ce292924b51783cc98807b0b518243965752eca77bb1e80ada",
    );
    expect(result.proposal).toMatchObject({ status: "pending_review", commitments: [promise] });
    expect(result.loop).toMatchObject({ loop_id: "loop-1", state_revision: 4, ball: "tyler" });
    const methods = invoke.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("commitments.create");
    expect(MOONSLEEP_CUSTOMER_INVESTIGATION_RUNTIME_METHOD_ALLOWLIST).not.toContain(
      "commitments.create",
    );
    expect(MOONSLEEP_CUSTOMER_INVESTIGATION_RUNTIME_METHOD_ALLOWLIST).not.toContain(
      "memory.evidence.observations.commit",
    );
    expect(methods).not.toContain("memory.evidence.observations.commit");
    expect(result.loop).toMatchObject({ commitment_ids: [] });
  });

  it("persists the structured envelope and every cited reference when the agent answers in JSON", async () => {
    const cited = `record_${"e".repeat(64)}`;
    const session = fakeSessionRuntime({
      reply: [
        "Investigation done.",
        "```json",
        JSON.stringify({
          triage: "shipping_status",
          customer_need: "Where is the order",
          current_truth: "Order state unavailable on this runtime",
          unknown_or_contradictory: ["order state"],
          affected_loop_refs: ["loop-1"],
          affected_commitment_refs: [],
          proposed_response: {
            send: false,
            draft: "Hi, your Baby Pink cover ships from California.",
          },
          proposed_operations: [],
          approval_items: [{ vector: "customer_send", summary: "send the draft" }],
          follow_up: "confirm order state",
          coverage: { logical_message_ids: [logicalMessageId] },
          evidence_references: [logicalMessageId, cited],
        }),
        "```",
      ].join("\n"),
    });

    const result = await executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
      store,
      wait: noWait,
    });

    expect(result.proposal).toMatchObject({
      status: "pending_review",
      envelope_parse_error: null,
      // "shipping_status" is the model's phrase; the vocabulary value reaches the inbox.
      envelope: {
        triage: "where_is_my_order",
        triage_raw: "shipping_status",
      },
      triage_class: "where_is_my_order",
      triage_exact: false,
      affected_loop_refs: ["loop-1"],
      approval_items: [{ vector: "customer_send", summary: "send the draft" }],
      cited_references: [logicalMessageId, cited],
      evidence_references: [logicalMessageId, recordId, cited].toSorted(),
      operating_brief: { status: "unavailable" },
      draft_withheld: null,
    });
  });

  it("withholds a draft that tells the customer we are checking, keeping it beside the envelope", async () => {
    // Tyler 2026-09-07: "we're checking whether any part has been labelled" is never acceptable.
    const session = fakeSessionRuntime({
      reply: [
        "```json",
        JSON.stringify({
          triage: "shipping_status",
          customer_need: "Where is the order",
          current_truth: "label bought 9/4, no carrier scan",
          unknown_or_contradictory: [],
          proposed_response: {
            send: false,
            draft:
              "Hi Alice,\nI'm checking the shipping arrangements because the current status doesn't match the plan.\nBest,\nTyler",
          },
          proposed_operations: [],
          approval_items: [{ vector: "customer_send", summary: "send the draft" }],
          follow_up: "",
          coverage: { logical_message_ids: [logicalMessageId] },
          evidence_references: [logicalMessageId],
        }),
        "```",
      ].join("\n"),
    });

    const result = await executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
      store,
      wait: noWait,
    });

    expect(result.proposal).toMatchObject({
      status: "pending_review",
      envelope_parse_error: null,
      draft_withheld: 'hedged draft withheld: "I\'m checking"',
      envelope: {
        proposed_response: {
          send: false,
          draft: null,
          withheld_reason: 'hedged draft withheld: "I\'m checking"',
        },
      },
    });
    expect(result.proposal).toMatchObject({
      envelope: {
        proposed_response: { withheld_draft: expect.stringContaining("shipping arrangements") },
      },
    });
  });

  it("persists a proposed brief revision as an approval item, never applying it", async () => {
    const session = fakeSessionRuntime({
      reply: [
        "```json",
        JSON.stringify({
          triage: "supply_update",
          customer_need: "none",
          current_truth: [],
          unknown_or_contradictory: [],
          affected_loop_refs: [],
          affected_commitment_refs: [],
          proposed_response: { send: false, draft: null },
          proposed_operations: [],
          approval_items: [],
          follow_up: "",
          coverage: { logical_message_ids: [logicalMessageId] },
          evidence_references: [logicalMessageId],
          brief_revision_proposal: {
            text: "LA Pillow fills about 800 orders on 9/5; quote next-week delivery for fills.",
            reason: "partner mail in this thread announced the fill",
          },
        }),
        "```",
      ].join("\n"),
    });

    const result = await executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
      store,
      wait: noWait,
    });

    expect(result.proposal).toMatchObject({
      brief_revision_proposal: {
        text: "LA Pillow fills about 800 orders on 9/5; quote next-week delivery for fills.",
        reason: "partner mail in this thread announced the fill",
      },
      approval_items: [
        {
          vector: "brief_revision",
          summary: "partner mail in this thread announced the fill",
        },
      ],
    });
    expect(session.invoke.mock.calls.map((call) => call[0])).not.toContain(
      "moonsleep.customer_operations.brief.publish",
    );
  });

  it("stops re-sending after one worker loss and fails with the second loss", async () => {
    const session = fakeSessionRuntime({
      reply: null,
      turnRuns: [
        {
          id: "jobrun-turn-dead-1",
          status: "failed",
          error: "lease_expired:2026-09-05T06:18:44.335Z",
          input_json: JSON.stringify({ request_id: "jobrun-customer-1" }),
        },
        {
          id: "jobrun-turn-dead-2",
          status: "failed",
          error: "lease_lost",
          input_json: JSON.stringify({
            request_id: "jobrun-customer-1:resend1",
          }),
        },
      ],
    });

    await expect(
      executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
        store,
        wait: noWait,
      }),
    ).rejects.toThrow(
      "turn jobrun-customer-1:resend1 failed in its worker run: failed: lease_lost",
    );
    expect(session.sends).toHaveLength(2);
  });

  it("binds the reply through the user message carrying its run marker, across interleaved turns", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "… Run jobrun-other." }],
        __nexus: { turn_id: "t1" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "other customer" }],
        __nexus: { turn_id: "t1" },
      },
      {
        role: "user",
        content: [{ type: "text", text: "… Run req." }],
        __nexus: { turn_id: "t2" },
      },
    ];
    expect(
      findMoonSleepCustomerTurnReply(messages, {
        requestId: "req",
        knownTurnIds: new Set(),
      }),
    ).toBe(null);
    expect(
      findMoonSleepCustomerTurnReply(
        [
          ...messages,
          {
            role: "assistant",
            content: [{ type: "text", text: "later other" }],
            __nexus: { turn_id: "t3" },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "ours" }],
            __nexus: { turn_id: "t2" },
          },
        ],
        { requestId: "req", knownTurnIds: new Set() },
      ),
    ).toMatchObject({ text: "ours", turnId: "t2" });
    expect(
      findMoonSleepCustomerTurnReply(
        [
          {
            role: "assistant",
            content: "bound by request id",
            turn_id: "req",
          },
        ],
        { requestId: "req", knownTurnIds: new Set() },
      ),
    ).toMatchObject({ text: "bound by request id", turnId: "req" });
  });

  it.each([
    [{ no_effect: false }, "no_effect=true"],
    [{ live: false }, "only live inbound"],
    [{ direction: "outbound" }, "only live inbound"],
    [{ situation_digest: "0".repeat(64) }, "digest does not match"],
    [
      {
        situation: {
          ...situation,
          customer: { entity_id: "entity-customer-2" },
        },
        situation_digest: canonicalJsonSha256({
          ...situation,
          customer: { entity_id: "entity-customer-2" },
        }),
      },
      "another customer Entity",
    ],
  ])("rejects unsafe or unsealed input %#", async (overrides, expected) => {
    const session = fakeSessionRuntime();
    await expect(
      executeMoonSleepCustomerInvestigation(context(overrides, session.invoke), {
        store,
        wait: noWait,
      }),
    ).rejects.toThrow(expected);
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it("does not persist an authentication failure as a customer proposal", async () => {
    const session = fakeSessionRuntime({
      reply: "HTTP 401: Missing scopes: api.responses.write.",
    });

    await expect(
      executeMoonSleepCustomerInvestigation(context({}, session.invoke), {
        store,
        wait: noWait,
      }),
    ).rejects.toThrow("customer investigation agent authentication failed");
    expect(session.sends).toHaveLength(1);
  });
});

describe("investigator child findings", () => {
  it("turns a carrier tracking link in a draft into the tracking number (2026-09-23)", () => {
    expect(
      trackingLinksAsNumbers(
        "Here's your USPS tracking: https://tools.usps.com/go/TrackConfirmAction.action?tLabels=9334610549500002826452",
      ),
    ).toBe("Here's your USPS tracking: 9334610549500002826452");
    expect(
      trackingLinksAsNumbers(
        "Track it here: https://www.ups.com/track?tracknum=1z16e46gyw07807679.",
      ),
    ).toBe("Track it here: 1Z16E46GYW07807679.");
    expect(trackingLinksAsNumbers("See https://moonsleep.co/pages/returns for details.")).toBe(
      "See https://moonsleep.co/pages/returns for details.",
    );
    const envelope = normalizeCustomerDraftLinks({
      proposed_response: {
        send: false,
        draft: "Tracking: https://www.fedex.com/fedextrack/?trknbr=398765432109",
      },
    });
    expect(envelope).toMatchObject({ proposed_response: { draft: "Tracking: 398765432109" } });
  });
});

describe("packaged worker bridge", () => {
  function bridge(reply: string) {
    const session = fakeSessionRuntime({ reply });
    const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
      switch (method) {
        case "agents.sessions.bound.list":
          return { sessions: [] };
        case "agents.sessions.bound.ensure":
          return { session_id: params.session_id };
        case "agents.sessions.bound.get":
          return { cli_resume_id: null, compactions: 0 };
        case "agents.sessions.workspace.check":
          return { ready: true };
        case "agents.sessions.workspace.prepare":
          return {
            sessionDir: "sandbox",
            links: { linked: [], kept: [] },
            compactions: 0,
            lastRead: null,
            policy: { commit: "current", copied: 11, missing: [], changed: true },
          };
        case "agents.sessions.workspace.read_marker":
          return {};
        case "agents.sessions.workspace.outbox":
          return {
            text: JSON.stringify([
              { logical_message_id: logicalMessageId, draft: "A draft only." },
            ]),
          };
        case "jobs.invoke":
          return { run: { id: "draft-1" } };
        case "jobs.list":
          return {
            jobs: [
              {
                id: "investigation",
                name: "moonsleep.customer_operations.investigate_no_effect_v1",
              },
            ],
          };
        case "jobs.runs.list":
          return {
            runs: [
              {
                id: "earlier",
                completed_at: new Date(0).toISOString(),
                output: {
                  proposal: {
                    envelope: { triage: "where_is_my_order", customer_need: "Order #12345" },
                  },
                },
              },
            ],
          };
        case "moonsleep.customer_operations.inbox.list":
          return { pending_count: 1 };
        case "moonsleep.customer_operations.inspect":
          return { status: "ok", revision: "r1" };
        default:
          return session.invoke(method, params);
      }
    });
    const ctx = context({}, invoke);
    ctx.job.name = "moonsleep.customer_operations.investigate_no_effect_v1";
    return { ctx, invoke, session };
  }

  it("replays a sealed situation with a proposed promise through the packaged worker", async () => {
    const promise = { statement: "We will replace this on Friday.", due_condition: "Friday" };
    const reply = [
      "```json",
      JSON.stringify({
        triage: "where_is_my_order",
        commitments: [promise],
        customer_need: "Replacement",
        current_truth: "No replacement yet",
        proposed_response: { send: false, draft: "Proposed reply." },
        approval_items: [{ summary: "Review promise" }],
        evidence_references: [recordId],
      }),
      "```",
    ].join("\n");
    const { ctx, invoke, session } = bridge(reply);
    const result = await execute(ctx);
    expect(result).toMatchObject({
      ok: true,
      no_effect: true,
      effects_allowed: false,
      proposal: { status: "pending_review", commitments: [promise] },
      loop: { commitment_ids: [] },
    });
    expect(session.sends).toMatchObject([{ deliver: false, idempotency_key: ctx.run.id }]);
    expect(invoke.mock.calls.map(([method]) => method)).not.toContain("commitments.create");
    expect(result.proposal_sha256).toBe(canonicalJsonSha256(result.proposal));
    expect(await execute(bridge(reply).ctx)).toEqual(result);
  });

  it.each([
    { method: "commitments.create" },
    { create_commitment: true },
    { commitment_ids: ["live"] },
    { effects_allowed: true },
  ])(
    "refuses commitment creation or effect authority before touching sessions %#",
    async (attack) => {
      const { ctx, invoke } = bridge("");
      Object.assign(ctx.input, attack);
      await expect(execute(ctx)).rejects.toThrow(/pending proposals only/);
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it("keeps the daily review pending on the desk", async () => {
    const { ctx, session } = bridge(
      '```json\n{"patterns":["a pattern"],"brief_revision_proposal":{"text":"proposal","reason":"review"}}\n```',
    );
    ctx.job.name = "moonsleep.customer_operations.daily_review_v1";
    ctx.input = {};
    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      effects_allowed: false,
      reviewed_run_ids: ["earlier"],
      proposal: { status: "pending_review", review_type: "daily_review" },
    });
    expect(session.sends).toMatchObject([{ deliver: false }]);
  });

  it("turns a bound sandbox outbox into an idempotent draft with no send", async () => {
    const { ctx, invoke, session } = bridge("Done");
    ctx.job.name = "moonsleep.customer_operations.agent_turn_v1";
    ctx.job.config.draft_job_id = "draft";
    ctx.input = { mode: "message", message: "Review the queue" };
    await expect(execute(ctx)).resolves.toMatchObject({ ok: true, no_effect: true, errors: [] });
    expect(session.sends).toMatchObject([{ deliver: false }]);
    const draft = invoke.mock.calls.find(([method]) => method === "jobs.invoke")![1];
    expect(draft).toMatchObject({
      job_id: "draft",
      idempotency_key: "moonsleep:customer-agent-draft:" + ctx.run.id + ":" + logicalMessageId,
    });
    ctx.job.name = "moonsleep.customer_operations.agent_draft_v1";
    ctx.input = draft.input as Record<string, unknown>;
    invoke.mockClear();
    await expect(execute(ctx)).resolves.toMatchObject({
      no_effect: true,
      source_run_id: ctx.run.id,
      proposal: {
        status: "proposed",
        envelope: { proposed_response: { send: false, draft: "A draft only." } },
      },
    });
    expect(invoke).not.toHaveBeenCalled();
  });
});
