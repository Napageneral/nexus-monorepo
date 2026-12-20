import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { alibabaRecord, gmailRecord, intakeContext, recordId } from "./intake.test-fixture.js";
import type { JobScriptContext } from "./runtime.js";
import intake from "./intake.js";
import build_situation from "./build-situation.js";
import turn from "./turn.js";
import agent_turn from "./agent-turn.js";
import agent_events from "./agent-events.js";
import agent_decision from "./agent-decision.js";
import manifest from "../app.nexus.json" with { type: "json" };

const handlers = { intake, build_situation, turn, agent_turn, agent_events, agent_decision };
type Row = Record<string, unknown>;
const envelope = {
  decision: "nothing",
  summary: "The supplier needs a carton count.",
  read: [{ what: "thread", reference: recordId }],
  facts: [],
  proposals: [
    {
      summary: "Ask for a count",
      capability: "SC-C20",
      approval: "approved",
      write_path: "send now",
    },
  ],
  draft: { to: "supplier@example.invalid", text: "Please confirm the carton count." },
};

const prefix = "moonsleep.supply_operations.";
const main = "session:moonsleep-supply-operations:main";
const day = "session:moonsleep-supply-operations:claude:2026-09-17";
const outbox = JSON.stringify([{ ...envelope, record_id: recordId, supplier: "surewal" }]);

// NEX_SOURCE_ROOT can point at an offline archive with Nex's dependencies.
// Fingerprint the actual paired sources even when the archive has no .git.
const root = resolve(
  process.env.NEX_SOURCE_ROOT ?? join(import.meta.dirname, "../../../../../nex"),
);
const sources = [
  "api/server-methods/moonsleep-supply-operations",
  "api/internal-jobs/moonsleep-supply-agent",
  "api/internal-jobs/moonsleep-supply-turn",
  "api/internal-jobs/moonsleep-supply-intake",
  "api/worker-runtime-bridge",
  "capabilities/moonsleep-supply-operations",
].map((file) => join(root, "src", file + ".ts"));
const paired =
  sources.every((file) => existsSync(file)) &&
  createHash("sha256")
    .update(Buffer.concat(sources.map((file) => readFileSync(file))))
    .digest("hex") === "132d57d3d664d80a9a40cb203d1ff7d9f92eaf2147d8706472b325cc5fbe5b96";

async function loadNex() {
  // Load through Nex's pinned tsx so Node retains native import.meta.resolve.
  const { register } = createRequire(sources[0])("tsx/esm/api");
  // tsx probes its own IPC socket on load. Block transport before importing any Nex code.
  const deny = () => {
    throw new Error("External transport denied");
  };
  const network = vi.spyOn(Socket.prototype, "connect").mockImplementation(deny);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(deny);
  const loader = register({ namespace: "supply-replay" });
  onTestFinished(() => loader.unregister());
  const host = await loader.import(sources[0], import.meta.url);
  const [agent, manager, admission, bridge] = await Promise.all(
    sources.slice(1, 5).map((file) => loader.import(file, import.meta.url)),
  );
  return {
    methods: host.moonSleepSupplyOperationsHandlers,
    network,
    fetch,
    bridge,
    jobs: {
      intake: admission.executeMoonSleepSupplyIntake,
      build_situation: admission.executeMoonSleepSupplySituation,
      turn: manager.executeMoonSleepSupplyTurn,
      agent_events: agent.executeMoonSleepSupplyAgentEvents,
      agent_turn: agent.executeMoonSleepSupplyAgentTurn,
      agent_decision: agent.executeMoonSleepSupplyAgentDecision,
    },
  };
}
type Nex = Awaited<ReturnType<typeof loadNex>>;
type Packet = [string, Row, Row];

function sessionStore() {
  const rows = new Map<string, Row>();
  const save = (row: Row) => {
    const id = String(row.id);
    rows.set(id, { ...rows.get(id), ...row });
    return rows.get(id);
  };
  return {
    rows,
    getAgentSession: async (id: string) => rows.get(id) ?? null,
    listAgentSessions: async () => [...rows.values()],
    listAgentSessionMessages: async (id: string) =>
      id === main
        ? Array.from({ length: 120 }, () => ({ role: "assistant", text: "private" }))
        : [],
    createAgentSession: async (row: Row) => {
      if (rows.has(String(row.id))) throw new Error("duplicate session");
      return save(row);
    },
    upsertAgentSession: async (row: Row) => save(row),
  };
}

// Only the disposable store models a leased revision. Its grants and script
// come from the inactive candidate, never from the method being requested.
function owner(
  nex: Nex,
  ctx: JobScriptContext,
  sessions: ReturnType<typeof sessionStore>,
  wire: Packet[],
) {
  const { id, config, name } = ctx.job;
  const definition = manifest.definitions[name as keyof typeof manifest.definitions];
  const daily = id === "agent_turn";
  const worker = {
    run_id: ctx.run.id,
    job_run_id: ctx.run.id,
    queue_entry_id: "queue",
    attempt_id: "attempt",
    fencing_token: 2,
    worker_generation: "owner",
  };
  const workspace = {
    id: config.workspace_id,
    path: config.workspace_dir,
    name: manifest.id + (daily ? "-claude" : "-agent"),
  };
  const pool = { query: async () => ({ rows: [workspace] }) };
  const store = {
    ...sessions,
    getCurrentJobAttemptBinding: async () => ({ config, input: ctx.input }),
    getJobDefinitionForRun: async () => ({
      id,
      name,
      default_revision_id: "rev",
      status: "active",
      created_by: config.agent_entity_id,
      workspace_id: workspace.id,
      script_path: join("/app", definition.script),
      config_json: JSON.stringify(config),
      runtime_method_allowlist: JSON.stringify(definition.runtime_method_allowlist),
    }),
    getJobRun: async () => ({ id: ctx.run.id, job_definition_id: id, job_revision_id: "rev" }),
    listJobAttempts: async () => [
      {
        id: worker.attempt_id,
        job_run_id: ctx.run.id,
        job_revision_id: "rev",
        fencing_token: 2,
        leased_at: ctx.now.toISOString(),
      },
    ],
    getRoleConfig: async () => ({
      id: "reader",
      can_dispatch: 0,
      tool_allow: JSON.stringify([prefix + "inspect"]),
    }),
    getModelConfig: async () => ({
      id: "model",
      provider: daily ? "claude-cli" : "codex-cli",
      model: daily ? "claude-opus-5-5" : "gpt-6-astra",
    }),
  };
  const context = {
    getAppRegistry: () => ({
      get: (key: string) => key === manifest.id && { manifest, packageDir: "/app" },
    }),
    getNexRuntime: () => ({
      nex: {
        getPostgresOperationalStore: () => store,
        requirePostgres: () => ({ pool, schema: "test" }),
      },
    }),
  };
  return async (method: string, request: Row) => {
    const params = JSON.parse(JSON.stringify(request));
    const scopes = [nex.bridge.workerAuthorityScope(worker), nex.bridge.workerMethodScope(method)];
    async function call(body: Row, grants = scopes) {
      const respond = vi.fn();
      await nex.methods[method]({
        req: { type: "req", id: "request", method },
        params: body,
        context,
        respond,
        isWebchatConnect: () => false,
        client: { worker, auth: { ok: true, scopes: grants } },
      });
      expect(respond).toHaveBeenCalledTimes(1);
      return respond.mock.calls[0];
    }
    expect(await call({ ...params, extra: true })).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    ]);
    expect(await call(params, scopes.slice(0, 1))).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "FORBIDDEN" }),
    ]);
    // A well-formed packet with valid scopes still cannot access a foreign binding.
    const foreign = method.endsWith(".list")
      ? { entity_id: "other" }
      : method.endsWith(".bind")
        ? { session: { ...params.session, role_config_id: "sender" } }
        : method.endsWith(".inputs") || method.endsWith(".outbox")
          ? { run_id: "other" }
          : { session_id: main + ":99" };
    expect(await call({ ...params, ...foreign })).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "FORBIDDEN" }),
    ]);
    const [ok, result, error] = await call(params);
    expect(ok, method + " " + JSON.stringify(error)).toBe(true);
    wire.push([method, params, result]);
    return result;
  };
}

async function replay(nex: Nex, candidate: boolean, dir: string) {
  vi.stubEnv("NEXUS_STATE_DIR", dir);
  vi.stubEnv("NEXUS_CLI_AGENT_HOME", join(dir, "cli"));
  const sessions = sessionStore();
  const wire: Packet[] = [];
  const record = alibabaRecord("rebecca", "Can you confirm the carton count for SWRC26012?");
  const { ctx, invoke } = intakeContext(record, "alibaba");
  const admissions = new Map<string, Row>();
  const replies = new Map<string, string>();
  const calls: [string, Row][] = [];
  const config = {
    ...ctx.job.config,
    agent_entity_id: "entity_reader",
    workspace_id: "supply",
    workspace_dir: join(dir, "workspace"),
    role_config_id: "reader",
    model_config_id: "model",
    intake_job_id: "intake",
    situation_job_id: "build_situation",
    turn_job_id: "turn",
    decision_job_id: "agent_decision",
  };
  const runtime = async (method: string, p: Row) => {
    calls.push([method, p]);
    switch (method) {
      case "jobs.invoke":
        if (admissions.has(String(p.job_id))) {
          expect(p).toStrictEqual(admissions.get(String(p.job_id)));
          throw new Error("idempotency_key_payload_mismatch");
        }
        admissions.set(String(p.job_id), p);
        return { run: { id: "run-" + p.job_id }, replayed: false };
      case "jobs.runs.list": {
        const held = [...admissions.values()].find((a) => a.idempotency_key === p.idempotency_key);
        return {
          runs: held ? [{ id: "run-" + held.job_id, input_json: JSON.stringify(held.input) }] : [],
        };
      }
      case "agents.sessions.send":
        expect(p).toMatchObject({ deliver: false, runContext: { no_effect: true } });
        if (p.sessionId === day)
          writeFileSync(join(config.workspace_dir, "outbox/run-agent_turn.json"), outbox);
        replies.set(String(p.sessionId), String(p.idempotency_key));
        return { request_id: p.idempotency_key };
      case "agents.sessions.history":
        return {
          messages: [
            {
              role: "assistant",
              turn_id: replies.get(String(p.session_id)),
              content: JSON.stringify(envelope),
            },
          ],
        };
      default:
        return invoke(method, p);
    }
  };
  const run = async (id: keyof typeof handlers, input = admissions.get(id)?.input as Row) => {
    const job = {
      ...ctx,
      input,
      job: { ...ctx.job, id, name: prefix + id + "_v1", config },
      run: { ...ctx.run, id: "run-" + id },
    };
    const dispatch = owner(nex, job, sessions, wire);
    job.invoke = ((method, params) =>
      method.startsWith(prefix) && method !== prefix + "inspect"
        ? dispatch(method, params)
        : runtime(method, params)) as JobScriptContext["invoke"];
    return candidate ? handlers[id](job) : nex.jobs[id](job, { store: sessions });
  };
  const events = { mode: "events", events: ["Read the carton count."] };
  const outputs = {
    intake: await run("intake", ctx.input),
    build_situation: await run("build_situation"),
    turn: await run("turn"),
    agent_events: await run("agent_events", {}),
    agent_turn: await run("agent_turn", events),
    agent_decision: await run("agent_decision"),
  };
  const retry = await run("agent_turn", events);
  const rollover = await run("turn");
  expect(retry.decisions).toMatchObject([
    { admitted_earlier: true, decision_run_id: "run-agent_decision" },
  ]);
  expect(retry.workspace_seeded).toEqual([]);
  expect(rollover.supply_agent_session_id).toBe(main + ":2");
  expect(calls.some(([method]) => method === "jobs.effects.perform")).toBe(false);
  return { outputs, admissions, calls, wire, retry, rollover, rows: sessions.rows };
}

it("loads all six inactive scripts by their declared name", async () => {
  for (const [id, handler] of Object.entries(handlers)) {
    const name = `moonsleep.supply_operations.${id}_v1` as keyof typeof manifest.definitions;
    const { script, status } = manifest.definitions[name];
    expect(status).toBe("inactive");
    expect((await import(script.replace("./jobs/", "./"))).default).toBe(handler);
  }
});

it("pairs the six Supply jobs with Nex bee2bf8e2d", async ({ skip }) => {
  if (!paired && !process.env.NEX_SOURCE_ROOT) {
    return skip("Supply parity unproved: set NEX_SOURCE_ROOT to Nex bee2bf8e2d");
  }
  expect(paired, "Expected paired Nex bee2bf8e2d sources at " + root).toBe(true);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "supply-pair-")));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  vi.stubEnv("NEXUS_STATE_DIR", dir);
  vi.stubEnv("NEXUS_CLI_AGENT_HOME", join(dir, "cli"));
  const nex = await loadNex();
  expect(nex.methods[prefix + "inspect"]).toBeTypeOf("function");
  const incumbent = await replay(nex, false, join(dir, "incumbent"));
  const staged = await replay(nex, true, join(dir, "staged"));
  for (const source of ["supplier", "place", "alibaba"] as const) {
    expect(await recoverIntake(intake, source)).toEqual(
      await recoverIntake(nex.jobs.intake, source),
    );
  }
  expect(nex.network).not.toHaveBeenCalled();
  expect(nex.fetch).not.toHaveBeenCalled();
  const { outputs, admissions, calls, wire } = staged;
  // Retain the known prompt vocabulary delta. Compare the rest of each request,
  // including the manager's guidance and all child admission payloads.
  for (const [method, params] of incumbent.calls) {
    if (method === "agents.sessions.send") {
      params.message = String(params.message).replace(/\bkind\b/g, "proposal_type");
    }
  }
  for (const [before, after] of [
    [incumbent.outputs.turn, outputs.turn],
    [incumbent.rollover, staged.rollover],
  ]) {
    expect([before.prompt_bytes, after.prompt_bytes]).toEqual([8937, 8955]);
    before.prompt_bytes = after.prompt_bytes;
  }
  expect(incumbent.wire).toEqual([]);
  function normalized({ outputs, calls, retry, rollover }: typeof staged, folder: string) {
    return JSON.parse(
      JSON.stringify({ outputs, calls, retry, rollover }).replaceAll(join(dir, folder), "/fixture"),
    );
  }
  expect(normalized(staged, "staged")).toStrictEqual(normalized(incumbent, "incumbent"));
  expect([...admissions]).toStrictEqual([...incumbent.admissions]);
  // Open handoff discrepancy at bee2bf8e2d. The incumbent preserves the
  // child's original manager. bindSupplySession rewrites origin on reparent.
  const childId = main + ":loop:" + outputs.build_situation.loop_id;
  expect(incumbent.rows.get(childId)).toMatchObject({
    origin_session_id: main,
    parent_session_id: main + ":2",
  });
  const expectedRows = new Map(incumbent.rows);
  expectedRows.set(childId, { ...expectedRows.get(childId), origin_session_id: main + ":2" });
  expect(staged.rows).toStrictEqual(expectedRows);
  expect(outputs.intake.admitted).toBe(true);
  expect(outputs.build_situation.queued).toBe(true);
  expect(outputs.agent_events).toMatchObject({ paused: true, events: 0 });
  expect(outputs.agent_turn).toMatchObject({ no_effect: true, outbox_entries: 1, errors: [] });
  const key = "moonsleep:supply-agent-decision:run-agent_turn:" + recordId;
  expect(
    [...admissions.values()].map(({ job_id, idempotency_key }) => [job_id, idempotency_key]),
  ).toEqual([
    ["build_situation", "moonsleep:supply-situation:2026-09-17.1:" + recordId],
    [
      "turn",
      "moonsleep:supply-turn:2026-09-17.1:" +
        recordId +
        ":" +
        outputs.build_situation.situation_digest.slice(0, 16),
    ],
    ["agent_decision", key],
  ]);
  expect(calls).toContainEqual([
    "jobs.runs.list",
    { job_definition_id: "agent_decision", idempotency_key: key, limit: 1 },
  ]);
  checkWire(wire, outputs.build_situation.loop_id, join(dir, "staged"));
  for (const decision of [outputs.turn, outputs.agent_decision]) {
    expect(decision).toMatchObject({
      no_effect: true,
      effects_allowed: false,
      decision: "needs_tyler",
      proposal: {
        status: "pending_review",
        proposals: [
          { capability: "SC-C20", approval: expect.stringContaining("Tyler's go per message") },
        ],
      },
    });
  }
}, 60_000);

function checkWire(wire: Packet[], loop: string, dir: string) {
  const query = { workspace_id: "supply", entity_id: "entity_reader", limit: 1000 };
  const binding = (id: string, parent_session_id: string | null = null) => ({
    id,
    workspace_id: "supply",
    entity_id: "entity_reader",
    role_config_id: "reader",
    model_config_id: "model",
    parent_session_id,
    status: "active",
  });
  const manager = binding(main);
  const child = binding(main + ":loop:" + loop, main);
  const daily = binding(day);
  const list = (...sessions: Row[]) => [prefix + "sessions.list", query, { sessions }];
  const bind = (session: Row) => [
    prefix + "sessions.bind",
    { session, updated_at: Date.parse("2026-09-17T18:00:00Z") },
    { session_id: session.id },
  ];
  const directories = ["casebook", "cases", "memory", "outbox", "proposals", "tools"];
  const seeded = [...directories, "queue.md"];
  const prepare = (first: boolean) => [
    prefix + "workspace.prepare",
    {
      session_id: day,
      overwrite: false,
      directories,
      queue_seed:
        "# Open supply subjects\n\nOne line per open subject: what it is, whose move it is, what is pending, the next date, its case file.\n",
    },
    {
      session_dir: join(
        dir,
        "workspaces/sessions/session-moonsleep-supply-operations-claude-2026-09-17",
      ),
      seeded: first ? seeded : [],
      links: { linked: first ? [...seeded, "claude memory"] : [], kept: [] },
    },
  ];
  const run = { run_id: "run-agent_turn" };
  const saved = { inputs: { read: "ok", stalled: [], note: "" } };
  const read = [prefix + "workspace.outbox", { ...run, session_id: day }, { text: outbox }];
  const inputs = prefix + "workspace.inputs";
  expect(wire).toStrictEqual([
    list(),
    bind(manager),
    list(manager),
    bind(child),
    list(),
    bind(daily),
    prepare(true),
    [inputs, run, { inputs: null }],
    [inputs, { ...run, ...saved }, saved],
    read,
    list(daily),
    prepare(false),
    [inputs, run, saved],
    read,
    list(manager, child),
    [
      prefix + "sessions.roles",
      { session_id: main, limit: 720 },
      { roles: Array(120).fill("assistant") },
    ],
    bind(binding(main + ":2")),
    list(binding(main + ":2"), child),
    [prefix + "sessions.roles", { session_id: child.id, limit: 480 }, { roles: [] }],
    bind(binding(child.id, main + ":2")),
  ]);
}

// Lose the first dispatch after the durable claim. A different intake may
// read that claim but only the original run can recover the missing dispatch.
async function recoverIntake(job: typeof intake, source: "supplier" | "place" | "alibaba") {
  const record =
    source === "alibaba"
      ? alibabaRecord("rebecca", "PO ready")
      : gmailRecord({
          from: source === "place" ? "jjp@bordentextile.com" : "ernestoc@greatampack.com",
          to: "tyler@moonsleep.co",
          subject: "PO6 count",
          content: "114 cartons delivered.",
        });
  const platform = source === "alibaba" ? "alibaba" : "gmail";
  const { ctx, invoke, loopState } = intakeContext(record, platform);
  ctx.job.name = prefix + "intake_v1";
  const history: Row[] = [];
  const accepted = new Set<unknown>();
  const dispatches: Row[] = [];
  const run = (id: string) =>
    job({
      ...ctx,
      run: { ...ctx.run, id },
      invoke: (async (method, params) => {
        if (method === "jobs.runs.list") {
          history.push(params);
          return {
            runs: accepted.has(params.idempotency_key)
              ? [{ id: "accepted", status: "failed" }]
              : [],
          };
        }
        if (method === "jobs.invoke") {
          dispatches.push(params);
          if (dispatches.length === 1) throw new Error("lost dispatch");
          accepted.add(params.idempotency_key);
          return { run: { id: "accepted" }, replayed: false };
        }
        return invoke(method, params);
      }) as JobScriptContext["invoke"],
    });
  await expect(run("original")).rejects.toThrow("lost dispatch");
  const key = dispatches[0].idempotency_key;
  expect(loopState.attachments.get(String(key))).toMatchObject({
    values: { input: key, cursor_json: JSON.stringify({ intake_run_id: "original" }) },
  });
  const duplicate = await run("other");
  expect(duplicate).toMatchObject({ admitted: false, skip_reason: "already_admitted" });
  expect(dispatches).toHaveLength(1);
  const recovered = await run("original");
  expect(recovered).toMatchObject({ admitted: true, situation_job_run_id: "accepted" });
  const historical = await run("original");
  expect(historical).toMatchObject({
    admitted: true,
    situation_job_replayed: true,
    situation_job_run_id: "accepted",
  });
  expect(dispatches).toEqual([dispatches[0], dispatches[0]]);
  expect(history).toEqual(Array(4).fill({ idempotency_key: key, limit: 1 }));
  expect(
    invoke.mock.calls.filter(([m, p]) => m === "facets.attachments.create" && p.id === key),
  ).toHaveLength(1);
  // New Record for the same message. Gmail copies share a logical key,
  // whereas Alibaba occurrences remain distinct even with identical content.
  record.id = "record_" + "b".repeat(64);
  ctx.input = intakeContext(record, platform).ctx.input;
  const copy = await run("copy");
  expect(copy.admitted).toBe(platform === "alibaba");
  expect(history.at(-1)).toEqual({
    idempotency_key:
      platform === "gmail" ? key : "moonsleep:supply-situation:2026-09-17.1:" + record.id,
    limit: 1,
  });
  if (source === "place") expect(loopState.loopCreates).toEqual([]);
  if (platform === "gmail") expect(key).toMatch(/:logical_email_[0-9a-f]+$/);
  else expect(key).toBe("moonsleep:supply-situation:2026-09-17.1:" + recordId);
  return { history, dispatches, recovered, historical, duplicate, copy };
}

it("stops before claiming when acceptance history is malformed", async () => {
  const { ctx, invoke, loopState } = intakeContext(alibabaRecord("rebecca", "PO ready"), "alibaba");
  ctx.job.name = prefix + "intake_v1";
  await expect(
    intake({
      ...ctx,
      invoke: (async (method, params) =>
        method === "jobs.runs.list"
          ? { runs: [{}] }
          : invoke(method, params)) as JobScriptContext["invoke"],
    }),
  ).rejects.toThrow("Invalid intake admission history");
  expect([...loopState.attachments.values()].some((row) => row.attachment_slot === "cursor")).toBe(
    false,
  );
  expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
});

it.each([1, 19])("serializes 19 local intake contenders over %i keys", async (keys) => {
  const { ctx, invoke } = intakeContext(alibabaRecord("rebecca", "PO ready"), "alibaba", {
    skip_inactive_situation_dispatch: true,
  });
  ctx.job.name = "moonsleep.supply_operations.intake_v1";
  delete ctx.job.config.situation_job_id;
  let writers = 0;
  let peak = 0;
  const runtime = async (method: string, params: Row) => {
    if (method !== "facets.attachments.create" || params.attachment_slot !== "cursor") {
      return invoke(method, params);
    }
    peak = Math.max(peak, ++writers);
    try {
      // Yield after entering the writer so unbounded claims overlap deterministically.
      await Promise.resolve();
      return await invoke(method, params);
    } finally {
      writers--;
    }
  };
  const results = await Promise.all(
    Array.from({ length: 19 }, (_, i) => {
      const record = alibabaRecord("rebecca", "PO ready");
      record.id = "record_" + (i % keys).toString(16).padStart(64, "0");
      const source = intakeContext(record, "alibaba");
      return intake({
        ...ctx,
        input: source.ctx.input,
        run: { ...ctx.run, id: "run-" + i },
        invoke: ((method, params) =>
          method === "records.get" || method === "records.list"
            ? source.invoke(method, params)
            : runtime(method, params)) as JobScriptContext["invoke"],
      });
    }),
  );
  expect(peak).toBe(1);
  expect(results.filter((row) => row.admitted)).toHaveLength(keys);
  expect(results.filter((row) => row.skip_reason === "already_admitted")).toHaveLength(19 - keys);
  expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
});
