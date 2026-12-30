import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sessions } from "./runtime.js";
import { buildMoonSleepCustomerInvestigationInput } from "./moonsleep-customer-investigation.js";
import execute from "./index.js";
import { mockInvoke } from "./test-runtime.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BoundResume, JobScriptContext, Row } from "./runtime.js";
import { MOONSLEEP_AGENT_POLICY_FILES, moonSleepAgentPolicyRead } from "./moonsleep-customer-agent.js";

const CONFIG = {
  agent_entity_id: "entity-agent",
  workspace_id: "workspace-claude",
  role_config_id: "role-claude",
  model_config_id: "model-opus",
  draft_job_id: "jobdef-draft",
};

function context(input: Record<string, unknown>, invoke = vi.fn()): JobScriptContext {
  return {
    job: { id: "job-turn", name: "turn", description: null, config: CONFIG },
    run: { id: "jobrun-turn-1", trigger_source: "manual", created_at: new Date(0).toISOString() },
    input,
    abortSignal: new AbortController().signal,
    now: new Date("2026-09-23T20:30:00Z"),
    invoke,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as JobScriptContext;
}

const resumed: BoundResume = { cli_resume_id: "cli-123", compactions: 3 };
const emptyResume: BoundResume = { cli_resume_id: null, compactions: 0 };

describe("MoonSleep dedicated Customer Operations agent", () => {
  it("refuses a host acknowledgement for another session", async () => {
    const invoke = mockInvoke(async () => ({ session_id: "foreign" }));
    await expect(sessions(invoke).upsertAgentSession({ ...binding, id: day })).rejects.toThrow(
      "session binding not confirmed",
    );
  });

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
    const invoke = mockInvoke(async () => response);
    await expect(sessions(invoke).getBoundResume("session")).rejects.toThrow(
      "invalid bound session resume state",
    );
    expect(invoke).toHaveBeenCalledWith("agents.sessions.bound.get", { session_id: "session" });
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
    pages?: Record<string, unknown>;
    acknowledgement?: Row | Error;
    previousCursor?: number;
    previousRoundup?: number;
    now?: string;
  }) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "jobs.runs.list") {
        const page = String(
          params.job_definition_id === "job-turn" ? params.status : params.job_definition_id,
        );
        if (opts.pages && Object.hasOwn(opts.pages, page)) {
          const response = opts.pages[page];
          return typeof response === "function" ? response(params) : response;
        }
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
        if (opts.acknowledgement instanceof Error) throw opts.acknowledgement;
        return opts.acknowledgement ?? { run: { id: "jobrun-turn-events" } };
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

  const cursor = Date.parse("2026-09-23T16:10:00Z");
  const morning = Date.parse("2026-09-23T12:00:00Z");
  const afternoon = Date.parse("2026-09-23T20:00:00Z");

  function messages(count: number, tied = false) {
    return Array.from({ length: count }, (_, i) => ({
      id: `intake-${i + 1}`,
      created_at: cursor + (tied ? 1 : i + 1),
      output_json: { admitted: true, logical_message_id: `lm_${i + 1}` },
    })).reverse();
  }

  function sourcePages(intake: Row[], watch: Row[] = []) {
    return { "job-intake": { runs: intake }, "job-watch": { runs: watch } };
  }

  async function pass(pages: Row, previous: Row = { cursor_ms: cursor }) {
    const { ctx, calls } = eventsRuntime({
      pages: { ...pages, "job-events": { runs: [{ id: "prior", output_json: previous }] } },
    });
    const result = await execute(ctx);
    const turns = calls.filter((call) => call.method === "jobs.invoke");
    expect(turns).toHaveLength(1);
    const { input, idempotency_key } = turns[0].params;
    const watchReads = calls
      .filter(({ params }) => params.job_definition_id === "job-watch")
      .map(({ params }) => [params.limit, params.offset ?? 0]);
    return {
      result,
      events: (input as { events: string[] }).events,
      key: idempotency_key,
      watchReads,
    };
  }

  it("drains 201 newest-first messages as 200 + 1 using only the covered cursor in each key", async () => {
    const pages = sourcePages(messages(201));
    const first = await pass(pages);
    expect(first.result).toMatchObject({ events: 200, cursor_ms: cursor + 200 });
    expect(first.key).toBe(`moonsleep:customer-agent-events:${cursor}:${cursor + 200}`);
    const second = await pass(pages, first.result);
    expect(second.result).toMatchObject({ events: 1, cursor_ms: cursor + 201 });
    expect(second.key).toBe(`moonsleep:customer-agent-events:${cursor + 200}:${cursor + 201}`);
    expect([...first.events, ...second.events]).toEqual(
      Array.from({ length: 201 }, (_, i) =>
        `New message from an unknown sender to our mail (message lm_${i + 1}).`,
      ),
    );
  });

  it("keeps intake and watch ties together even when a later row would fit", async () => {
    const pages = sourcePages(messages(201), [
      {
        created_at: cursor + 200,
        output_json: { input_events: [{ wake: true, order_reference: "#42", summary: "shipped" }] },
      },
    ]);
    const first = await pass(pages);
    expect(first.result).toMatchObject({ events: 199, cursor_ms: cursor + 199 });
    const second = await pass(pages, first.result);
    expect(second.events).toEqual([
      expect.stringContaining("lm_200)"),
      "#42: shipped.",
      expect.stringContaining("lm_201)"),
    ]);
  });

  it("reserves the roundup slot once and charges duplicate lines only once", async () => {
    const intake = messages(200);
    intake.splice(199, 0, { ...intake[199], id: "copy", created_at: cursor + 2 });
    const pages = sourcePages(intake);
    const first = await pass(pages, { cursor_ms: cursor, roundup_ms: morning });
    expect(first.events[0]).toMatch(/^Scheduled roundup/);
    expect(first.result).toMatchObject({ events: 200, cursor_ms: cursor + 199, roundup_ms: afternoon });
    expect(first.key).toBe(
      `moonsleep:customer-agent-events:${cursor}:${cursor + 199}:roundup-${afternoon}`,
    );
    const second = await pass(pages, first.result);
    expect(second.events).toEqual([expect.stringContaining("lm_200)")]);
  });

  async function refusePage(pages: Row, error: RegExp, previousRoundup = morning) {
    const { ctx, calls } = eventsRuntime({ pages, previousCursor: cursor, previousRoundup });
    await expect(execute(ctx)).rejects.toThrow(error);
    expect(calls.some((call) => call.method === "jobs.invoke")).toBe(false);
  }

  it("refuses an indivisible first group, including when a roundup reduces the budget", async () => {
    await refusePage(sourcePages(messages(201, true)), /200-line budget/, afternoon);
    await refusePage(sourcePages(messages(200, true)), /199-line budget/);
  });

  it.each(["job-events", "queued", "running", "job-intake", "job-watch"])(
    "rejects missing or malformed runs on the %s page before requesting a turn",
    async (page) => {
      for (const payload of [{}, { records: [] }, { runs: {} }, { runs: [null] }]) {
        await refusePage({ [page]: payload }, /jobs\.runs\.list/);
      }
    },
  );

  it("rejects incomplete watch events and unplaceable source rows", async () => {
    for (const output_json of [
      {},
      { input_events: {} },
      { input_events: [], input_events_truncated: true },
    ]) {
      const watch = [{ created_at: cursor + 2, output_json }];
      await refusePage(sourcePages(messages(1), watch), /input_events/);
    }
    await refusePage(sourcePages([{ created_at: "invalid" }]), /created_at/);
  });

  const watchInterval = 5 * 60_000;
  function watchHistory(newer: number): Row[] {
    return Array.from({ length: newer + 1 }, (_, index) => {
      const step = newer - index;
      return {
        created_at: cursor + step * watchInterval,
        output_json: {
          input_events:
            step <= 1 ? [{ wake: true, order_reference: `#${step}`, summary: "shipped" }] : [],
        },
      };
    });
  }

  function watchPages(history: Row[]) {
    return {
      "job-intake": { runs: [] },
      "job-watch": ({ limit }: { limit: number }) => ({ runs: history.slice(0, limit) }),
    };
  }

  it("recovers the oldest wake once after a four-hour pause and covers the quiet tail", async () => {
    const { result, events, key, watchReads } = await pass(watchPages(watchHistory(48)));
    const latest = cursor + 48 * watchInterval;
    expect(watchReads).toEqual([[24, 0], [400, 0]]);
    expect(events).toEqual(["#1: shipped."]);
    expect(result).toMatchObject({ events: 1, cursor_ms: latest, turn_run_id: "jobrun-turn-events" });
    expect(key).toBe(`moonsleep:customer-agent-events:${cursor}:${latest}`);
  });

  it("collects only from the replacement page when recovering", async () => {
    const history = watchHistory(48);
    const probe = history.slice(0, 24);
    probe[0] = { ...probe[0], output_json: { input_events: [{ wake: true, summary: "probe" }] } };
    const { events } = await pass({
      "job-intake": { runs: [] },
      "job-watch": ({ limit }: { limit: number }) => ({ runs: limit === 24 ? probe : history }),
    });
    expect(events).toEqual(["#1: shipped."]);
  });

  it("keeps the single watch read when the first page reaches the cursor", async () => {
    const { result, events, watchReads } = await pass(watchPages(watchHistory(23)));
    expect(watchReads).toEqual([[24, 0]]);
    expect(events).toEqual(["#1: shipped."]);
    expect(result.cursor_ms).toBe(cursor + 23 * watchInterval);
  });

  it("refuses a full intake page without coverage", async () => {
    await refusePage(sourcePages(messages(400)), /coverage at 400/);
  });

  it.each([24, 48, 400])("refuses a %i-row recovery reply without a cursor boundary", async (count) => {
    const history = watchHistory(count).slice(0, count);
    const { ctx, calls } = eventsRuntime({
      pages: watchPages(history),
      previousCursor: cursor,
      previousRoundup: morning,
    });
    await expect(execute(ctx)).rejects.toThrow(/coverage at 400/);
    expect(calls.filter(({ params }) => params.job_definition_id === "job-watch")).toHaveLength(2);
    expect(calls.some(({ method }) => method === "jobs.invoke")).toBe(false);
  });

  it("rejects invalid timestamps, disorder and incomplete events beyond the first watch page", async () => {
    const history = watchHistory(48);
    await refusePage(watchPages([...history, { created_at: "bad" }]), /created_at/);
    await refusePage(watchPages([...history, history[47]]), /newest-first/);
    for (const output_json of [
      { input_events: [], input_events_truncated: true },
      { input_events: [null] },
      { input_events: [{ wake: "false" }] },
    ]) {
      history[47] = { ...history[47], output_json };
      await refusePage(watchPages(history), /input_events/);
    }
  });

  it.each([
    {},
    { ok: false, run: { id: "rejected" } },
    { run: { id: "replayed", status: "failed" } },
    { run: { id: "cancelled", status: "cancelled" } },
    new Error("turn unavailable"),
  ])("rejects an unsuccessful recovery acknowledgement %j", async (acknowledgement) => {
    const { ctx, calls } = eventsRuntime({
      pages: watchPages(watchHistory(48)),
      previousCursor: cursor,
      acknowledgement,
    });
    await expect(execute(ctx)).rejects.toThrow(/turn invocation|turn unavailable/);
    expect(calls.filter(({ method }) => method === "jobs.invoke")).toHaveLength(1);
  });

  it.each([{}, { run: {} }, { run: { id: "  " } }, { run: { id: 123 } }])(
    "returns no progress without an acknowledged turn ID in %j",
    async (acknowledgement) => {
      const { ctx, calls } = eventsRuntime({
        acknowledgement,
        previousCursor: cursor,
        previousRoundup: morning,
      });
      await expect(execute(ctx)).rejects.toThrow(/nonblank run\.id/);
      expect(calls.filter((call) => call.method === "jobs.invoke")).toHaveLength(1);
    },
  );

  it("covers quiet rows without invoking a turn", async () => {
    const { ctx, calls } = eventsRuntime({
      previousCursor: cursor,
      pages: sourcePages(
        [{ created_at: cursor + 1, output_json: { admitted: false } }],
        [{ created_at: cursor + 2, output_json: { input_events: [{ wake: false }] } }],
      ),
    });
    expect(await execute(ctx)).toMatchObject({ events: 0, cursor_ms: cursor + 2 });
    expect(calls.some((call) => call.method === "jobs.invoke")).toBe(false);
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

// Opt in with NEX_SOURCE=/path/to/nex (Git objects and locked dev dependencies).
// Never execute the working tree. A missing pin or broken loader in a paired run is fatal.
const revision = "1484794c74af3d823d6eb831efa312eed5b50e1f";
const source = process.env.NEX_SOURCE;
const turn = "moonsleep.customer_operations.agent_turn_v1";
const review = "moonsleep.customer_operations.daily_review_v1";
const investigation = "moonsleep.customer_operations.investigate_no_effect_v1";
const day = "session:moonsleep-customer-operations:claude:2026-09-23";
const main = "session:moonsleep-customer-operations:main";
const binding = {
  workspace_id: CONFIG.workspace_id,
  entity_id: CONFIG.agent_entity_id,
  role_config_id: CONFIG.role_config_id,
  model_config_id: CONFIG.model_config_id,
};
const reader = { workspace_id: binding.workspace_id, entity_id: binding.entity_id, limit: 1000 };
const record = "record_" + "a".repeat(64);
const message = "logical_email_" + "b".repeat(64);
const sessionMethods = [
  "workspace.check",
  "bound.list",
  "bound.ensure",
  "workspace.prepare",
  "bound.get",
  "workspace.read_marker",
  "workspace.outbox",
].map((id) => "agents.sessions." + id);

type SessionJob = typeof turn | typeof review | typeof investigation;
type Incumbent = (ctx: JobScriptContext, deps: Row) => Promise<Row>;
type Handler = (options: Row) => Promise<void>;

if (!source) console.warn("Customer paired rehearsal UNPROVED: set NEX_SOURCE to run against " + revision);
describe.skipIf(!source)("paired Customer session owner at " + revision, () => {
  let root: string;
  let handlers: Record<string, Handler>;
  let operators: Record<string, Handler>;
  let operations: Record<string, Row>;
  let authority: (worker: Row) => string;
  let incumbent: Record<string, Incumbent>;
  let retiredPolicy: (query: Row) => Row;
  let unregister: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "customer-replay-"));
    vi.stubEnv("NEXUS_STATE_DIR", join(root, "state"));
    vi.stubEnv("NEXUS_CLI_AGENT_HOME", join(root, "state", "cli"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source!, ...args], {
        maxBuffer: 256 * 1024 * 1024,
      });
    const src = join(root, "src");
    mkdirSync(src);
    execFileSync("tar", ["xf", "-", "-C", src], { input: git("archive", revision + ":src") });
    const pkg = join(root, "package.json");
    writeFileSync(pkg, git("show", revision + ":package.json"));
    symlinkSync(resolve(source!, "node_modules"), join(root, "node_modules"), "dir");
    const loader = createRequire(pkg)("tsx/esm/api").register({ namespace: root });
    unregister = loader.unregister;
    const load = (file: string) => loader.import("./src/" + file + ".ts", pkg);
    const server = await load("api/server-methods/moonsleep-customer-operations");
    handlers = server.moonSleepCustomerSessionHandlers;
    operators = server.moonSleepCustomerOperationsHandlers;
    const capabilities = await load("capabilities/moonsleep-customer-operations");
    operations = capabilities.MOONSLEEP_CUSTOMER_OPERATIONS_RUNTIME_OPERATION_TAXONOMY;
    retiredPolicy = server.inspectPolicy;
    authority = (await load("api/worker-runtime-bridge")).workerAuthorityScope;
    const job = (name: string) => load("api/internal-jobs/moonsleep-customer-" + name);
    incumbent = {
      [turn]: (await job("agent")).executeMoonSleepCustomerAgentTurn,
      [review]: (await job("daily-review")).executeMoonSleepCustomerDailyReview,
      [investigation]: (await job("investigation")).executeMoonSleepCustomerInvestigation,
      "moonsleep.customer_operations.intake_v1": (await job("intake")).executeMoonSleepCustomerIntake,
    };
    expect(Object.keys(handlers).sort()).toEqual(sessionMethods.toSorted());
  }, 60_000);

  afterAll(async () => {
    try {
      await unregister?.();
    } finally {
      vi.unstubAllEnvs();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the worker descriptors separate from all four operator handlers", () => {
    const ids = ["approve", "brief.publish", "inbox.list", "inspect"].map(
      (id) => "moonsleep.customer_operations." + id,
    );
    expect(Object.keys(operators).sort()).toEqual(ids);
    expect(Object.keys(operations).sort()).toEqual([...ids, ...sessionMethods].sort());
    for (const method of sessionMethods) expect(operations[method].agent_visible).toBe(false);
  });

  function host(name: SessionJob, resume?: BoundResume) {
    const ctx = context({ mode: "message", message: "Anything new?" });
    ctx.job.id = "job-" + name;
    ctx.run.id = "run-" + name;
    const dir = join(root, "state", "workspace");
    rmSync(join(root, "state"), { recursive: true, force: true });
    for (const folder of ["casebook", "cases", "outbox", "memory"]) {
      mkdirSync(join(dir, folder), { recursive: true });
    }
    writeFileSync(join(dir, "queue.md"), "");
    const outbox = JSON.stringify([{ logical_message_id: message, draft: "Draft only." }]);
    writeFileSync(join(dir, "outbox", ctx.run.id + ".json"), outbox);
    ctx.job = { ...ctx.job, name, config: { ...CONFIG, workspace_dir: dir } };
    const worker = {
      run_id: ctx.run.id,
      job_run_id: ctx.run.id,
      attempt_id: "attempt",
      queue_entry_id: "entry",
      fencing_token: 1,
      worker_label: "customer",
      lane_id: "lane",
      worker_generation: "owner",
    };
    const auth = {
      ok: true,
      entity_id: "svc:nex-worker/customer",
      scopes: [authority(worker), ...sessionMethods.map((method) => "method:" + method)],
    };
    const job = {
      id: ctx.job.id,
      name,
      default_revision_id: "revision",
      workspace_id: CONFIG.workspace_id,
      execution_profile_revision_id: "job_profile_agent_r1",
      script_path: "/app/jobs/index.ts",
      config_json: JSON.stringify(ctx.job.config),
    };
    const run = {
      id: ctx.run.id,
      job_definition_id: job.id,
      job_revision_id: "revision",
      started_at: ctx.now.toISOString(),
    };
    // Force ensure on a drifted conversation and preserve its private routing state.
    let row: Row | null =
      name === turn && resume
        ? {
            ...binding,
            id: day,
            role_config_id: "old",
            origin: "moonsleep_customer_operations",
            status: "active",
            routing_key: JSON.stringify({
              claudeCliSessionId: resume.cli_resume_id,
              compactionCount: resume.compactions,
            }),
          }
        : null;
    const writes: Row[] = [];
    function save(change: Row) {
      row = { ...row, ...change };
      writes.push(row);
      return row;
    }
    const store = {
      hasCurrentJobAttemptAuthority: vi.fn(async () => true),
      getJobRun: async () => run,
      getJobDefinitionForRun: async () => job,
      getJobDefinition: async () => job,
      getRoleConfig: async () => ({ id: binding.role_config_id }),
      getModelConfig: async () => ({ id: binding.model_config_id }),
      getAgentSession: async () => row,
      listAgentSessions: async () => (row ? [row] : []),
      listAgentSessionMessages: async () => [],
      createAgentSession: save,
      patchAgentSession: save,
      upsertAgentSession: save,
    };
    const pool = {
      query: async ({ text, values }: { text: string; values: string[] }) => {
        if (text !== 'SELECT * FROM "owner"."workspaces" WHERE id=$1' || values[0] !== CONFIG.workspace_id)
          throw new Error("only the registered workspace can be read");
        return { rows: [{ id: CONFIG.workspace_id, path: dir }] };
      },
    };
    const api = {
      getAppRegistry: () => ({ get: () => ({ state: "active", packageDir: "/app" }) }),
      getNexRuntime: () => ({
        nex: {
          getPostgresOperationalStore: () => store,
          requirePostgres: () => ({ pool, schema: "owner" }),
        },
      }),
    };
    const calls: Array<{ method: string; params: Row; ok: boolean; result: Row; error?: Row }> = [];
    async function call(method: string, params: Row) {
      const respond = vi.fn();
      await handlers[method]({
        req: { type: "req", id: "replay", method },
        params,
        client: { auth, worker },
        context: api,
        respond,
      });
      expect(respond).toHaveBeenCalledTimes(1);
      const [ok, result, error] = respond.mock.calls[0];
      calls.push(structuredClone({ method, params, ok, result, error }));
      if (!ok) throw new Error(error.message);
      return result;
    }
    return { ctx, store, run, row, writes, call, calls, outbox };
  }

  it.each([
    "workspace_id",
    "role_config_id",
    "model_config_id",
    "entity_id",
    "id",
    "origin",
    "parent_session_id",
  ])("denies a foreign stored %s without disclosing resume state", async (field) => {
    const h = host(turn, resumed);
    Object.assign(h.row!, binding, { [field]: "foreign" });
    await expect(h.call("agents.sessions.bound.get", { session_id: day })).rejects.toThrow(/unavailable/);
    expect(h.calls[0].result).toBeUndefined();
    expect(JSON.stringify(h.calls)).not.toContain("cli-123");
    expect(h.writes).toEqual([]);
  });

  it.each(["workspace_id", "entity_id", "role_config_id", "model_config_id", "session_id"])(
    "refuses a substituted %s before creating a session",
    async (field) => {
      const h = host(turn);
      await expect(
        h.call("agents.sessions.bound.ensure", {
          ...binding,
          session_id: day,
          [field]: "foreign",
        }),
      ).rejects.toThrow(/unavailable/);
      expect(h.writes).toEqual([]);
    },
  );

  it("denies foreign outbox runs and caller-supplied workspace or policy paths", async () => {
    const h = host(turn, resumed);
    Object.assign(h.row!, binding);
    const session = { session_id: day };
    await expect(h.call("agents.sessions.workspace.outbox", { ...session, run_id: "other" }))
      .rejects.toThrow(/unavailable/);
    await expect(h.call("agents.sessions.workspace.check", {
      workspace_id: CONFIG.workspace_id, workspace_dir: "/foreign",
    })).rejects.toThrow(/unavailable/);
    await expect(h.call("agents.sessions.workspace.prepare", {
      ...session, workspace_id: CONFIG.workspace_id, policy_files: ["../other"],
    })).rejects.toThrow(/unavailable/);
    expect(h.writes).toEqual([]);
  });

  it("rejects stale attempts and revisions before binding", async () => {
    const h = host(turn);
    const ensure = () => h.call("agents.sessions.bound.ensure", { ...binding, session_id: day });
    h.store.hasCurrentJobAttemptAuthority.mockResolvedValueOnce(false);
    await expect(ensure()).rejects.toThrow(/unavailable/);
    h.run.job_revision_id = "old";
    await expect(ensure()).rejects.toThrow(/unavailable/);
    expect(h.writes).toEqual([]);
  });

  // The production reader is retired. Exercise the unreachable continuation separately
  // with the same synthetic policy on both sides, never mint a successful marker.
  async function replay(
    name: SessionJob,
    staged: boolean,
    continuation?: BoundResume,
    changedPolicy = false,
  ) {
    const h = host(name, continuation);
    const { ctx } = h;
    if (name === review) ctx.input = {};
    if (name === investigation)
      ctx.input = buildMoonSleepCustomerInvestigationInput({
        customer: { entity_id: "customer" },
        logical_message_id: message,
        triggering_record_id: record,
        source_record_ids: [record],
        thread_source_record_ids: [record],
        communication_stream_id: "stream",
        channel: { platform: "gmail", connection_id: null, thread_id: null },
        previous_agent_run_id: null,
        operating_brief: { status: "unavailable", reason: "none" },
        evidence_cutoff: ctx.now.toISOString(),
      });
    const policy = {
      commit: "fixture",
      copied: 0,
      missing: [],
      changed: changedPolicy,
      ...(changedPolicy && { changedFiles: ["docs/systems/customer-service/policy.md"] }),
    };
    const lastRead = { commit: changedPolicy ? "previous" : policy.commit, compactions: 1 };
    const transcript: Row[] = [];
    const trace: Row[] = [];
    const jobs = [{ name: investigation, id: "investigation" }];
    const runs = [
      {
        id: "prior",
        completed_at: ctx.now.toISOString(),
        output: { proposal: { envelope: { triage: "where_is_my_order" } } },
      },
    ];
    const reply =
      name === review
        ? { patterns: ["Delivery"] }
        : {
            triage: "where_is_my_order",
            customer_need: "Replacement",
            commitments: [{ statement: "Proposed replacement" }],
            proposed_response: { send: false, draft: "Draft only." },
          };
    function transport(method: string, params: Row) {
      switch (method) {
        case "jobs.list":
          return { jobs };
        case "jobs.runs.list":
          return { runs };
        case "moonsleep.customer_operations.inbox.list":
          return { pending_count: 1 };
        case "moonsleep.customer_operations.inspect":
          return { status: "unavailable" };
        case "agents.sessions.history":
          return { messages: [...transcript] };
        case "agents.sessions.send": {
          expect(params).toMatchObject({
            deliver: false,
            idempotency_key: ctx.run.id,
            runContext: { no_effect: true },
          });
          const text = "```json\n" + JSON.stringify(reply) + "\n```";
          for (const [role, body] of [
            ["user", params.message],
            ["assistant", text],
          ]) {
            transcript.push({
              role,
              content: [{ type: "text", text: body }],
              timestamp: transcript.length + 1,
              __nexus: { turn_id: "answer", message_id: role },
            });
          }
          return { status: "queued", request_id: params.idempotency_key };
        }
        case "jobs.invoke":
          return { run: { id: "draft" } };
        default:
          throw new Error("transport denied: " + method);
      }
    }
    const invoke = mockInvoke(async (method: string, params: Row) => {
      if (staged && Object.hasOwn(handlers, method)) {
        const result = await h.call(method, params);
        if (continuation && method === "agents.sessions.workspace.prepare") {
          expect(result.policy.commit).toBeNull();
          return { ...result, policy, lastRead };
        }
        return result;
      }
      if (!staged && method === "moonsleep.customer_operations.inspect" && params.focus === "policy") {
        return retiredPolicy({ customerEntityId: params.customer_entity_id, now: ctx.now });
      }
      const result = transport(method, params);
      trace.push(structuredClone({ method, params, result }));
      return result;
    });
    ctx.invoke = invoke;
    const deps = {
      store: {
        ...h.store,
        listJobDefinitions: async (params: Row) => (await invoke("jobs.list", params)).jobs,
        listJobRuns: async (params: Row) => (await invoke("jobs.runs.list", params)).runs,
      },
      ...(continuation && {
        syncPolicy: async (_invoke: unknown, dir: string) => {
          mkdirSync(join(dir, "policy"), { recursive: true });
          writeFileSync(join(dir, "policy", "READ.json"), JSON.stringify(lastRead));
          return policy;
        },
      }),
    };
    const run = staged ? execute(ctx) : incumbent[name](ctx, deps);
    const result: Row = await run.catch((error: Error) => {
      if (name !== turn || continuation) throw error;
      expect(error.message).toMatch(/no current policy.*retired on 2026-11-30/);
      return { denial: error.message };
    });
    // The incumbent upsert spells nullable columns explicitly. The packaged
    // investigation makes the absence of commitments explicit even without a loop.
    const effects = h.writes.map((row) => ({
      conversation_id: null,
      parent_session_id: null,
      origin_session_id: null,
      ...row,
    }));
    const comparison = { trace, effects, result: structuredClone(result) };
    expect(invoke.mock.calls).toHaveLength(
      trace.length + h.calls.length + Number(!staged && name === turn && !continuation),
    );
    if (!staged) {
      // Only translate the incumbent's old approval vocabulary. The prompt and
      // its history echo must agree, including the two extra bytes in "vector".
      if (name === investigation) {
        comparison.result.loop = { commitment_ids: [], ...(result.loop as Row) };
        comparison.result.prompt_bytes = Number(result.prompt_bytes) + 2;
      }
      if (name === review) {
        const proposal = comparison.result.proposal as Row;
        proposal.review_type = proposal.kind;
        delete proposal.kind;
        for (const item of proposal.approval_items as Row[]) {
          item.vector = item.kind;
          delete item.kind;
        }
      }
      const wire = JSON.stringify(trace, (_, value) =>
        typeof value === "string"
          ? value
              .replace("approval_items[{kind:", "approval_items[{vector:")
              .replace('"approval_items": [{"kind":', '"approval_items": [{"vector":')
          : value,
      );
      comparison.trace = JSON.parse(wire);
    }
    return { ...h, result, comparison };
  }

  it("stops only the retired-policy turn before requesting a model or draft", async () => {
    const before = await replay(turn, false);
    const after = await replay(turn, true);
    expect(after.comparison).toEqual(before.comparison);
    expect(after.comparison.trace).toEqual([]);
    expect(after.writes).toMatchObject([{ ...binding, id: day, status: "active" }]);
    expect(after.calls[1].result).toEqual({ sessions: [] });
    expect(after.calls.map((c) => c.method)).toEqual(sessionMethods.slice(0, 4));
    expect(after.calls[3].result.policy).toMatchObject({
      commit: null,
      error: expect.stringContaining("retired"),
    });
  });

  it.each([resumed, emptyResume])(
    "rehearses seven real owner calls with fixture policy and %j",
    async (resume) => {
      const before = await replay(turn, false, resume);
      const after = await replay(turn, true, resume);
      expect(after.comparison).toEqual(before.comparison);
      expect(after.result).toMatchObject({
        no_effect: true,
        errors: [],
        continues_conversation: !!resume.cli_resume_id,
      });
      expect(JSON.stringify(after.result)).not.toContain("cli-123");
      expect(after.calls.map((c) => c.method)).toEqual(sessionMethods);
      const session = { session_id: day };
      expect(after.calls.map((c) => c.params)).toEqual([
        { workspace_id: CONFIG.workspace_id },
        reader,
        { ...binding, ...session },
        {
          ...session,
          workspace_id: CONFIG.workspace_id,
          policy_files: MOONSLEEP_AGENT_POLICY_FILES,
        },
        session,
        {
          ...session,
          commit: "fixture",
          at: after.ctx.now.toISOString(),
          compactions: resume.compactions,
        },
        { ...session, run_id: after.ctx.run.id },
      ]);
      expect(after.calls.map((c) => c.ok)).toEqual([true, true, true, true, true, false, true]);
      expect(after.calls[0].result).toEqual({ ready: true });
      expect(after.calls[1].result).toEqual({
        sessions: [{ ...binding, id: day, role_config_id: null, status: "active" }],
      });
      expect(after.calls[2].result).toEqual(session);
      expect(after.calls[4].result).toEqual(resume);
      expect(after.writes).toMatchObject([{ ...binding, id: day, status: "active" }]);
      expect(after.calls[5].error).toMatchObject({
        code: "INVALID_REQUEST",
        message: "Customer session operation unavailable",
      });
      expect(after.calls[6].result).toEqual({ text: after.outbox });
      expect(after.ctx.invoke).toHaveBeenCalledWith(
        "agents.sessions.send",
        expect.objectContaining({
          message: expect.stringContaining(
            resume.cli_resume_id ? "compacted" : "start of today's conversation",
          ),
        }),
      );
      expect(after.ctx.invoke).toHaveBeenCalledWith(
        "jobs.invoke",
        expect.objectContaining({
          job_id: CONFIG.draft_job_id,
          idempotency_key: "moonsleep:customer-agent-draft:" + after.ctx.run.id + ":" + message,
        }),
      );
    },
  );

  it.each([true, false])(
    "reuses a conversation and marks only changed policy (changed=%s)",
    async (changed) => {
      const existing = { ...resumed, compactions: 1 };
      const before = await replay(turn, false, existing, changed);
      const after = await replay(turn, true, existing, changed);
      expect(after.comparison).toEqual(before.comparison);
      expect(after.result).toMatchObject({
        continues_conversation: true,
        policy_read: changed ? { files: ["policy/docs/systems/customer-service/policy.md"] } : null,
      });
      expect(
        after.calls.filter((call) => call.method === "agents.sessions.workspace.read_marker"),
      ).toHaveLength(changed ? 1 : 0);
    },
  );

  it.each([review, investigation] as const)(
    "%s binds only the main session and leaves a proposal",
    async (name) => {
      const full = await replay(turn, true, resumed);
      const before = await replay(name, false);
      const after = await replay(name, true);
      expect(after.comparison).toEqual(before.comparison);
      expect(after.result).toMatchObject({
        no_effect: true,
        effects_allowed: false,
        proposal: { status: "pending_review" },
        ...(name === investigation && { loop: { commitment_ids: [] } }),
      });
      expect(after.calls).toEqual([
        {
          method: "agents.sessions.bound.list",
          params: reader,
          ok: true,
          result: { sessions: [] },
        },
        {
          method: "agents.sessions.bound.ensure",
          params: { ...binding, session_id: main },
          ok: true,
          result: { session_id: main },
        },
      ]);
      // Even with all seven scopes, the host checks the job independently.
      for (const { method, params } of full.calls) {
        if (method === "agents.sessions.bound.list" || method === "agents.sessions.bound.ensure") continue;
        await expect(after.call(method, params)).rejects.toThrow(/unavailable/);
      }
      expect(after.writes).toHaveLength(1);
    },
  );

  // A claim or a failed run in acceptance history is never proof of a
  // successful Situation. Handoff still needs separate reconciliation (NX-P21).
  async function intakeReplay(staged: boolean, skip: boolean) {
    const name = "moonsleep.customer_operations.intake_v1";
    const projection = { id: "record_" + "c".repeat(64), platform: "nex-derived", received_at: 3 };
    const relay = "contact@mail.moonsleep.co";
    const form = {
      id: record,
      platform: "gmail",
      source_record_type: "gmail.message",
      timestamp: 1,
      received_at: 2,
      content: "Name: Jo\nEmail: Jo@example.com\nTopic: Help\n\nWrong colour.",
      connection_id: "gmail",
      thread_id: "thread",
      sender_entity_id: relay,
      sender_contact_id: relay,
      receiver_contact_id: "tyler@moonsleep.co",
      recipients: ["hello@moonsleep.co"],
      metadata: { direction: "inbound", headers: { message_id: "<form@example.com>" } },
    };
    let cursor: Row | undefined;
    let saved: { record_id: string; assertion: Row } | null = null;
    const history: Row[] = [];
    const attempts: Row[] = [];
    const trace: Row[] = [];
    const dispatches: Row[] = [];
    function answer(method: string, params: Row) {
      switch (method) {
        case "records.get":
          return { record: params.id === record ? form : projection };
        case "communications.messages.observe":
          return { replayed: !!cursor };
        case "contacts.observe":
          return { canonical_entity_id: "jo" };
        case "graph.configurations.register":
          return {};
        case "facets.definitions.get":
          return { definition: { id: params.id } };
        case "loops.get":
          throw new Error("offline loop store");
        case "jobs.runs.list":
          return { runs: history.slice() };
        case "facets.attachments.get":
          return { attachment: cursor };
        case "facets.attachments.create":
          if (cursor) throw new Error("duplicate claim");
          cursor = { ...params, revision: 1, lifecycle_state: "active" };
          return { attachment: cursor };
        case "jobs.invoke":
          dispatches.push(params);
          throw new Error("Situation dispatch failed");
        default:
          throw new Error("transport denied: " + method);
      }
    }
    const invoke = mockInvoke(async (method: string, params: Row) => {
      const call: Row = { method, params: structuredClone(params) };
      trace.push(call);
      try {
        call.result = structuredClone(answer(method, params));
        return call.result;
      } catch (error) {
        call.denial = String(error);
        throw error;
      }
    });
    const ctx = context(
      { event: { type: "record.ingested", properties: { platform: "gmail", record_id: record } } },
      invoke,
    );
    ctx.job = {
      ...ctx.job,
      name,
      id: "intake",
      config: {
        agent_entity_id: "session-agent",
        loop_actor_entity_id: "actor",
        situation_job_id: "situation",
        skip_inactive_situation_dispatch: skip,
      },
    };
    ctx.derivedRecords = {
      lookup: async () => saved,
      commit: async ({ assertion }) => (saved = { record_id: projection.id, assertion }),
    };
    const run = (id: string) => {
      ctx.run.id = id;
      return (staged ? execute(ctx) : incumbent[name](ctx, {})).then((result) => {
        attempts.push({ id, result });
        return result;
      });
    };
    if (skip) {
      await expect(run("original")).resolves.toMatchObject({
        customer_entity_id: "jo",
        admitted: true,
        situation_job_run_id: null,
      });
      expect(dispatches).toEqual([]);
    } else {
      await expect(run("original")).rejects.toThrow("Situation dispatch failed");
      await expect(run("copy")).resolves.toMatchObject({
        admitted: false,
        existing_situation_run_id: null,
      });
      expect(dispatches).toHaveLength(1);
      await expect(run("original")).rejects.toThrow("Situation dispatch failed");
      expect(dispatches).toHaveLength(2);
      expect(dispatches[1]).toEqual(dispatches[0]);
      const key = dispatches[0].idempotency_key;
      expect(dispatches[0]).toMatchObject({
        job_id: "situation",
        input: {
          customer_entity_id: "jo",
          loop_evidence: { counterparty_email: "jo@example.com" },
        },
        idempotency_key: expect.stringMatching(/^moonsleep:customer-situation:2026-09-01\.1:logical_email_/),
      });
      history.push({ id: "failed", status: "failed" });
      await expect(run("original")).resolves.toMatchObject({
        admitted: true,
        customer_entity_id: "jo",
        situation_job_run_id: "failed",
        situation_job_replayed: true,
      });
      expect(dispatches).toHaveLength(2);
      expect(invoke.mock.calls.filter(([m]) => m === "jobs.runs.list").map(([, p]) => p)).toEqual(
        Array(4).fill({ idempotency_key: key, limit: 1 }),
      );
      expect(cursor?.id).toBe(key);
      expect(
        trace
          .filter((c) =>
            ["jobs.runs.list", "facets.attachments.get", "facets.attachments.create", "jobs.invoke"].includes(
              String(c.method),
            ),
          )
          .map((c) => c.method),
      ).toEqual([
        "jobs.runs.list",
        "facets.attachments.get",
        "facets.attachments.create",
        "jobs.invoke",
        "jobs.runs.list",
        "facets.attachments.get",
        "jobs.runs.list",
        "facets.attachments.get",
        "jobs.invoke",
        "jobs.runs.list",
        "facets.attachments.get",
      ]);
    }
    expect(
      trace
        .filter((c) => c.denial && c.method !== "jobs.invoke")
        .every((c) => c.method === "loops.get" && c.denial === "Error: offline loop store"),
    ).toBe(true);
    expect(cursor).toMatchObject({
      subject_id: "actor",
      basis: { actor_entity_id: "actor" },
      values: { cursor_json: JSON.stringify({ intake_run_id: "original" }) },
    });
    expect(invoke).toHaveBeenCalledWith(
      "contacts.observe",
      expect.objectContaining({ contact_id: "jo@example.com" }),
    );
    return { trace, saved, cursor, attempts };
  }

  it.each([true, false])(
    "preserves form identity, actor and claim order (skip dispatch=%s)",
    async (skip) => {
      expect(await intakeReplay(true, skip)).toEqual(await intakeReplay(false, skip));
    },
  );
});
