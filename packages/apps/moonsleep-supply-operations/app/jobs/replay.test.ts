import { expect, it } from "vitest";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { alibabaRecord, intakeContext, recordId } from "./intake.test-fixture.js";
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

async function replay(jobs: typeof handlers) {
  const record = alibabaRecord("rebecca", "Can you confirm the carton count for SWRC26012?");
  const { ctx, invoke } = intakeContext(record, "alibaba");
  const admissions = new Map<string, Row>();
  const replies = new Map<string, string>();
  const calls: string[] = [];
  const config = {
    ...ctx.job.config,
    agent_entity_id: "entity_reader",
    workspace_id: "supply",
    workspace_dir: "/fixture",
    role_config_id: "reader",
    model_config_id: "model",
    intake_job_id: "intake",
    situation_job_id: "build_situation",
    turn_job_id: "turn",
    decision_job_id: "agent_decision",
  };
  const runtime = async (method: string, p: Row) => {
    calls.push(method);
    switch (method) {
      case "jobs.invoke":
        admissions.set(String(p.job_id), p);
        return { run: { id: "run-" + p.job_id }, replayed: false };
      case "jobs.runs.list":
        return { runs: [] };
      case "moonsleep.supply_operations.sessions.list":
        return { sessions: [] };
      case "moonsleep.supply_operations.sessions.bind":
        return { session_id: (p.session as Row).id };
      case "moonsleep.supply_operations.workspace.prepare":
        expect(p.overwrite).toBe(false);
        return { session_dir: "/session", seeded: [], links: { linked: [], kept: [] } };
      case "moonsleep.supply_operations.workspace.inputs":
        return { inputs: p.inputs ?? null };
      case "moonsleep.supply_operations.workspace.outbox":
        expect(p.run_id).toBe("run-agent_turn");
        return {
          text: JSON.stringify([{ ...envelope, record_id: recordId, supplier: "surewal" }]),
        };
      case "agents.sessions.send":
        expect(p).toMatchObject({ deliver: false, runContext: { no_effect: true } });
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
  const run = (id: keyof typeof handlers, input = admissions.get(id)?.input as Row) =>
    jobs[id]({
      ...ctx,
      input,
      job: { ...ctx.job, id, name: `moonsleep.supply_operations.${id}_v1`, config },
      run: { ...ctx.run, id: "run-" + id },
      invoke: runtime as JobScriptContext["invoke"],
    });
  const outputs = {
    intake: await run("intake", ctx.input),
    build_situation: await run("build_situation"),
    turn: await run("turn"),
    agent_events: await run("agent_events", {}),
    agent_turn: await run("agent_turn", { mode: "events", events: ["Read the carton count."] }),
    agent_decision: await run("agent_decision"),
  };
  return { outputs, admissions, calls };
}

it("runs each declared script under its exact name with only the fixture runtime", async () => {
  for (const [id, handler] of Object.entries(handlers)) {
    const name = `moonsleep.supply_operations.${id}_v1` as keyof typeof manifest.definitions;
    const { script } = manifest.definitions[name];
    expect((await import(script.replace("./jobs/", "./"))).default).toBe(handler);
  }
  const { outputs, admissions, calls } = await replay(handlers);
  expect(outputs.intake.admitted).toBe(true);
  expect(outputs.build_situation.queued).toBe(true);
  expect(outputs.agent_events).toMatchObject({ paused: true, events: 0 });
  expect(outputs.agent_turn).toMatchObject({ no_effect: true, outbox_entries: 1, errors: [] });
  expect([...admissions.keys()]).toEqual(["build_situation", "turn", "agent_decision"]);
  expect(calls).not.toContain("jobs.effects.perform");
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
  expect(await replay(handlers)).toEqual({ outputs, admissions, calls });
  // Golden workflow outputs from Napageneral/nex 9c36fb02f7, with the same fixture
  // and session/store doubles. Only the prompt length changed (proposal_type vocabulary).
  expect(outputs.turn.prompt_bytes).toBe(8955);
  const hashes = Object.fromEntries(
    Object.entries(outputs).map(([id, output]) => [
      id,
      canonicalJsonSha256({ ...output, prompt_bytes: undefined }),
    ]),
  );
  expect(hashes).toEqual({
    intake: "ce799f2a3935f03428dd720fff32a765227bb2b45645e87ab65c9a33f5cd5357",
    build_situation: "1b2fc2e86c9c9475c43d8349772630af30c8414deba01496c72f58c54a13dcd4",
    turn: "58dc8ed3eb7c1a30d9611883a4c236ff38a3e90be5232f3e9ab10e7dfc09f520",
    agent_events: "3dcba85641fb0e62d22245999def3b58abe3c403943d32eb55b418cb668391d3",
    agent_turn: "f46a559e97669c1cf6db5de914803d2ce9ba92c7c16d01f3510fc8a5d6d07e8b",
    agent_decision: "8cd6052b7f61bbdd6fff646e9389d7c701d88b57a1977698765f8312e0f12133",
  });
});

it.each([1, 19])("serializes 19 local intake contenders over %i keys", async (keys) => {
  const { ctx, invoke } = intakeContext(alibabaRecord("rebecca", "PO ready"), "alibaba", {
    skip_situation_dispatch: true,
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
