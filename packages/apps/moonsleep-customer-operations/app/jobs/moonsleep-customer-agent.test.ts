import execute from "./index.js";
import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { BoundResume, JobScriptContext, Row } from "./runtime.js";
import {
  ensureMoonSleepCustomerAgentDaySession,
  executeMoonSleepCustomerAgentTurn,
  MOONSLEEP_AGENT_POLICY_FILES,
  moonSleepAgentPolicyRead,
} from "./moonsleep-customer-agent.js";

const CONFIG = {
  agent_entity_id: "entity-agent",
  workspace_id: "workspace-claude",
  workspace_dir: "/var/lib/nex/state/workspaces/moonsleep-customer-operations-claude",
  role_config_id: "role-claude",
  model_config_id: "model-opus",
  draft_job_id: "jobdef-draft",
};

function context(input: Record<string, unknown>, invoke = vi.fn()): JobScriptContext {
  return {
    job: { id: "job-turn", name: "turn", description: null, config: CONFIG },
    run: { id: "jobrun-turn-1", trigger_source: "manual", created_at: new Date(0).toISOString() },
    input,
    now: new Date("2026-09-23T20:30:00Z"),
    invoke,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as JobScriptContext;
}

const emptyResume: BoundResume = { cli_resume_id: null, compactions: 0 };

function fakeStore(existing: Array<Row & { id: string }> = []) {
  const upserts: Array<Record<string, unknown>> = [];
  return {
    upserts,
    store: {
      listAgentSessions: vi.fn(async () => existing),
      upsertAgentSession: vi.fn(async (row: Record<string, unknown>) => {
        upserts.push(row);
      }),
      getBoundResume: vi.fn(async () => emptyResume),
    },
  };
}

describe("MoonSleep dedicated Customer Operations agent", () => {
  it("creates today's session bound to the role, model and workspace, and rebinds a drifted one", async () => {
    const fresh = fakeStore();
    const id = await ensureMoonSleepCustomerAgentDaySession({
      store: fresh.store,
      agentEntityId: "entity-agent",
      workspaceId: "workspace-claude",
      roleConfigId: "role-claude",
      modelConfigId: "model-opus",
      now: new Date("2026-09-23T20:00:00Z"),
    });
    expect(id).toBe("session:moonsleep-customer-operations:claude:2026-09-23");
    expect(fresh.upserts[0]).toMatchObject({
      id,
      workspace_id: "workspace-claude",
      role_config_id: "role-claude",
      model_config_id: "model-opus",
      status: "active",
    });
    const drifted = fakeStore([
      { id, status: "active", role_config_id: "role-old", model_config_id: "model-opus" },
    ]);
    await ensureMoonSleepCustomerAgentDaySession({
      store: drifted.store,
      agentEntityId: "entity-agent",
      workspaceId: "workspace-claude",
      roleConfigId: "role-claude",
      modelConfigId: "model-opus",
      now: new Date("2026-09-23T21:00:00Z"),
    });
    expect(drifted.upserts[0]).toMatchObject({ id, role_config_id: "role-claude" });
  });

  it("stops before the turn when the policy has no current commit (the retired copy)", async () => {
    const { store } = fakeStore();

    const invoke = mockInvoke(async (method: string) =>
      method.endsWith(".prepare")
        ? { policy: { commit: null, error: "retired on 2026-11-30" } }
        : { ready: true },
    );
    const runTurn = vi.fn();
    await expect(
      executeMoonSleepCustomerAgentTurn(
        context({ mode: "message", message: "Anything new?" }, invoke),
        {
          store,
          runTurn: runTurn as never,
        },
      ),
    ).rejects.toThrow(/no current policy.*retired on 2026-11-30/);
    expect(runTurn).not.toHaveBeenCalled();
  });

  const binding = {
    session_id: "session:moonsleep-customer-operations:claude:2026-09-23",
    workspace_id: CONFIG.workspace_id,
    entity_id: CONFIG.agent_entity_id,
    role_config_id: CONFIG.role_config_id,
    model_config_id: CONFIG.model_config_id,
  };
  const resumed: BoundResume = { cli_resume_id: "cli-123", compactions: 3 };

  function boundTurn(response: unknown, stored = binding) {
    const readResume = vi.fn(() => response);
    const invoke = mockInvoke(async (method, params) => {
      switch (method) {
        case "agents.sessions.workspace.check":
          return { ready: true };
        case "agents.sessions.bound.list":
          return { sessions: [] };
        case "agents.sessions.bound.ensure":
          return { session_id: params.session_id };
        case "agents.sessions.workspace.prepare":
          return { policy: { commit: "current" }, compactions: 1, lastRead: { compactions: 1 } };
        case "agents.sessions.bound.get":
          // Only the host sees the stored binding. Recheck it at the moment of disclosure.
          if (
            params.session_id !== stored.session_id ||
            stored.session_id !== binding.session_id ||
            stored.workspace_id !== binding.workspace_id ||
            stored.entity_id !== binding.entity_id ||
            stored.role_config_id !== binding.role_config_id ||
            stored.model_config_id !== binding.model_config_id
          ) throw new Error("foreign session binding");
          return readResume();
        case "agents.sessions.workspace.read_marker":
          return {};
        case "agents.sessions.workspace.outbox":
          return { text: "" };
        default:
          throw new Error("unexpected " + method);
      }
    });
    const runTurn = vi.fn().mockResolvedValue({ sessionId: binding.session_id, reply: {} });
    const ctx = context({ mode: "message", message: "Anything new?" }, invoke);
    const run = () => executeMoonSleepCustomerAgentTurn(ctx, { runTurn });
    return { run, invoke, runTurn, readResume };
  }

  it.each(["workspace_id", "role_config_id", "model_config_id", "entity_id", "session_id"])(
    "refuses a foreign %s before reading resume state",
    async (field) => {
      const host = boundTurn(resumed, { ...binding, [field]: "foreign" });
      await expect(host.run()).rejects.toThrow("foreign session binding");
      expect(host.readResume).not.toHaveBeenCalled();
      expect(host.runTurn).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    {},
    { compactions: 0 },
    { cli_resume_id: null },
    { ...resumed, cli_resume_id: 123 },
    { ...resumed, cli_resume_id: "" },
    { ...resumed, cli_resume_id: " " },
    { ...resumed, cli_resume_id: '{"cliSessionIds":{}}' },
    { ...resumed, compactions: "3" },
    { ...resumed, compactions: -1 },
    { ...resumed, compactions: 0.5 },
    { ...resumed, compactions: Number.MAX_SAFE_INTEGER + 1 },
    { routing_key: '{"claudeCliSessionId":"foreign"}' },
    { ...resumed, routing_key: '{"compactionCount":4}' },
    { ...emptyResume, cliSessionIds: { "claude-cli": "foreign" } },
  ])("rejects malformed or overbroad resume state %j", async (response) => {
    const host = boundTurn(response);
    await expect(host.run()).rejects.toThrow("invalid bound session resume state");
    expect(host.runTurn).not.toHaveBeenCalled();
  });

  it.each([
    [resumed, true, 3, "compacted"],
    [emptyResume, false, 1, "start of today's conversation"],
  ] as const)("uses only authorized resume state %j", async (resume, continues, count, reason) => {
    const host = boundTurn(resume);
    const result = await host.run();
    expect(result).toMatchObject({ continues_conversation: continues });
    expect(JSON.stringify(result)).not.toContain("cli-123");
    expect(host.invoke).toHaveBeenCalledWith("agents.sessions.bound.get", {
      session_id: binding.session_id,
    });
    expect(host.readResume).toHaveBeenCalledTimes(1);
    expect(host.invoke).toHaveBeenCalledWith(
      "agents.sessions.workspace.read_marker",
      expect.objectContaining({ compactions: count }),
    );
    expect(host.runTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: binding.session_id, prompt: expect.stringContaining(reason) }),
    );
    expect(host.invoke.mock.calls.map(([method]) => method)).toEqual([
      "agents.sessions.workspace.check",
      "agents.sessions.bound.list",
      "agents.sessions.bound.ensure",
      "agents.sessions.workspace.prepare",
      "agents.sessions.bound.get",
      "agents.sessions.workspace.read_marker",
      "agents.sessions.workspace.outbox",
    ]);
  });

  it("reads the policy into the conversation at the start of the day, after a compaction and when files change, and not otherwise", () => {
    const all = MOONSLEEP_AGENT_POLICY_FILES.length;
    const base = { commit: "c2", changedFiles: [] as string[] };
    const start = moonSleepAgentPolicyRead({
      ...base,
      newConversation: true,
      compactions: 0,
      lastRead: null,
    });
    expect(start?.files).toHaveLength(all);
    expect(start?.reason).toContain("start of today's conversation");
    expect(
      moonSleepAgentPolicyRead({
        ...base,
        newConversation: false,
        compactions: 2,
        lastRead: { commit: "c2", compactions: 1 },
      })?.reason,
    ).toContain("compacted");
    const changed = moonSleepAgentPolicyRead({
      newConversation: false,
      compactions: 1,
      lastRead: { commit: "c1", compactions: 1 },
      commit: "c2",
      changedFiles: ["docs/systems/customer-service/policy.md"],
    });
    expect(changed).toEqual({
      files: ["policy/docs/systems/customer-service/policy.md"],
      reason: "the policy store changed (commit c2)",
    });
    expect(
      moonSleepAgentPolicyRead({
        ...base,
        newConversation: false,
        compactions: 1,
        lastRead: { commit: "c2", compactions: 1 },
      }),
    ).toBeNull();
  });

  const intakeRun = (
    id: string,
    at: string,
    output: Record<string, unknown>,
    properties: Record<string, unknown> = {},
  ) => ({
    id,
    created_at: at,
    input_json: JSON.stringify({ event: { properties } }),
    output_json: JSON.stringify(output),
  });

  function eventsRuntime(opts: {
    paused?: boolean;
    busy?: string;
    previousCursor?: number;
    previousRoundup?: number;
    now?: string;
  }) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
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
                        roundup_ms: opts.previousRoundup,
                      }),
                    },
                  ]
                : [],
          };
        }
        if (params.job_definition_id === "job-turn") {
          return { runs: opts.busy === params.status ? [{ id: "jobrun-turn-busy" }] : [] };
        }
        if (params.job_definition_id === "job-intake") {
          return {
            runs: [
              intakeRun(
                "i_new",
                "2026-09-23T20:25:00Z",
                { admitted: true, logical_message_id: "lm_new" },
                { sender_contact_id: "kim@example.com", receiver_contact_id: "tyler@moonsleep.co" },
              ),
              intakeRun("i_skip", "2026-09-23T20:24:00Z", {
                admitted: false,
                skip_reason: "automated_sender",
                logical_message_id: "lm_skip",
              }),
              intakeRun("i_old", "2026-09-23T20:00:00Z", {
                admitted: true,
                logical_message_id: "lm_old",
              }),
            ],
          };
        }
        if (params.job_definition_id === "job-watch") {
          return {
            runs: [
              {
                id: "w1",
                created_at: "2026-09-23T20:25:00Z",
                output_json: JSON.stringify({
                  input_events: [
                    {
                      wake: true,
                      order_reference: "#24777",
                      summary: "labeled 1Z16E46G0312697410",
                      loop_id: "loop_a",
                    },
                    { wake: false, order_reference: "#24778", summary: "snapshot only" },
                  ],
                }),
              },
            ],
          };
        }
      }
      if (method === "jobs.invoke") {
        return { run: { id: "jobrun-turn-events" } };
      }
      throw new Error(`unexpected ${method}`);
    });
    const ctx = {
      job: {
        id: "job-events",
        name: "moonsleep.customer_operations.agent_events_v1",

        description: null,
        config: {
          intake_job_id: "job-intake",
          watch_job_id: "job-watch",
          turn_job_id: "job-turn",
          paused: opts.paused ?? false,
        },
      },
      abortSignal: new AbortController().signal,
      run: { id: "jobrun-events-1", trigger_source: "schedule", created_at: "" },
      input: {},
      now: new Date(opts.now ?? "2026-09-23T20:30:00Z"),
      invoke,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as JobScriptContext;
    return { ctx, calls };
  }

  it("sends what arrived since the last pass as one events turn and moves its cursor", async () => {
    const previous = Date.parse("2026-09-23T20:10:00Z");
    const { ctx, calls } = eventsRuntime({ previousCursor: previous });
    const out = await execute(ctx);
    const invoked = calls.filter((call) => call.method === "jobs.invoke");
    expect(invoked).toHaveLength(1);
    expect(invoked[0].params).toMatchObject({
      job_id: "job-turn",
      input: {
        mode: "events",
        events: [
          "New message from kim@example.com to tyler@moonsleep.co (message lm_new).",
          "#24777: labeled 1Z16E46G0312697410 (loop loop_a).",
        ],
      },
      idempotency_key: `moonsleep:customer-agent-events:${previous}:${Date.parse("2026-09-23T20:25:00Z")}`,
    });
    expect(out).toMatchObject({
      events: 2,
      turn_run_id: "jobrun-turn-events",
      cursor_ms: Date.parse("2026-09-23T20:25:00Z"),
    });
  });

  it("stays paused by default, and leaves events for the next pass while a turn is running", async () => {
    const paused = eventsRuntime({ paused: true, previousCursor: 5 });
    expect(await execute(paused.ctx)).toMatchObject({
      paused: true,
      cursor_ms: 5,
    });
    expect(paused.calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(0);
    const busy = eventsRuntime({ busy: "running", previousCursor: 7 });
    expect(await execute(busy.ctx)).toMatchObject({
      deferred: "a turn is running",
      cursor_ms: 7,
    });
    expect(busy.calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(0);
    // The first pass ever looks back ten minutes.
    const first = eventsRuntime({});
    expect(await execute(first.ctx)).toMatchObject({ events: 2 });
  });

  it("puts the 7am and 3pm refresh roundups on the event line, once each", async () => {
    const sevenAm = Date.parse("2026-09-23T12:00:00Z");
    const threePm = Date.parse("2026-09-23T20:00:00Z");
    // 3pm passed since the last roundup: the turn opens with it, ahead of the new events.
    const due = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T20:10:00Z"),
      previousRoundup: sevenAm,
    });
    expect(await execute(due.ctx)).toMatchObject({
      events: 3,
      roundup_ms: threePm,
    });
    const events = due.calls.find((call) => call.method === "jobs.invoke")?.params.input as {
      events: string[];
    };
    expect(events.events[0]).toMatch(/^Scheduled roundup, 3pm Central: walk queue\.md/u);
    // Nothing new arrived, and the roundup still goes.
    const quiet = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T20:26:00Z"),
      previousRoundup: sevenAm,
    });
    expect(await execute(quiet.ctx)).toMatchObject({
      events: 1,
      roundup_ms: threePm,
    });
    // The first pass only records where the schedule stands; a delivered roundup is not sent again.
    const first = eventsRuntime({ previousCursor: Date.parse("2026-09-23T20:26:00Z") });
    expect(await execute(first.ctx)).toMatchObject({
      events: 0,
      roundup_ms: threePm,
    });
    const done = eventsRuntime({
      previousCursor: Date.parse("2026-09-23T20:26:00Z"),
      previousRoundup: threePm,
    });
    expect(await execute(done.ctx)).toMatchObject({
      events: 0,
      roundup_ms: threePm,
    });
    // A deferred pass keeps it due; a paused feeder skips it.
    const busy = eventsRuntime({ busy: "running", previousCursor: 7, previousRoundup: sevenAm });
    expect(await execute(busy.ctx)).toMatchObject({
      roundup_ms: sevenAm,
    });
    const paused = eventsRuntime({ paused: true, previousCursor: 7, previousRoundup: sevenAm });
    expect(await execute(paused.ctx)).toMatchObject({
      roundup_ms: threePm,
    });
  });
});
