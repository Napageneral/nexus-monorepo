import { describe, expect, it, vi } from "vitest";
import manifest from "../app.nexus.json" with { type: "json" };
import methods from "../methods/index.js";
import install from "./install.js";
import activate from "./activate.js";
import deactivate from "./deactivate.js";
import upgrade from "./upgrade.js";
import uninstall from "./uninstall.js";
import { supplyJob } from "./runtime-work.js";
import type { JobScriptContext } from "../jobs/runtime.js";

const names = Object.keys(manifest.definitions);
const hooks = { install, activate, deactivate, upgrade, uninstall };
function lifecycle() {
  const state = {
    jobs: names.map((name) => ({
      name,
      status: name.endsWith(".intake_v1") ? "active" : "inactive",
    })),
    schedules: [{ enabled: false }],
    subscriptions: Array.from({ length: 18 }, (_, i) => ({ id: String(i), enabled: true })),
  };
  const before = structuredClone(state);
  const controller = new AbortController();
  const access = vi.fn(() => {
    throw new Error("Lifecycle touched runtime");
  });
  const ctx = {
    app: { id: manifest.id },
    abortSignal: controller.signal,
    get nex() {
      return access();
    },
  };
  return { state, before, controller, ctx, access };
}

describe("NX-P21 zero-write staging", () => {
  it("declares only inactive candidates and a read-only package report", async () => {
    expect(names).toHaveLength(6);
    expect(Object.values(manifest.definitions).every((job) => job.status === "inactive")).toBe(
      true,
    );
    expect(Object.keys(manifest.methods)).toEqual(Object.keys(methods));
    expect(Object.values(manifest.methods).map((m) => m.action)).toEqual(["read"]);
    expect(await methods["moonsleep-supply-operations.healthcheck"]()).toMatchObject({
      stage: "inert",
      registers_runtime_work: false,
      provider_write_authority: false,
    });
    expect(manifest).not.toHaveProperty("storage");
    expect(manifest).not.toHaveProperty("ui");
  });

  it.each(Object.entries(hooks))(
    "%s is idempotent and preserves the incumbent through failure",
    async (name, hook) => {
      const { ctx, state, before, controller, access } = lifecycle();
      expect(Object.values(manifest.hooks)).toContain(`./hooks/${name}.ts`);
      await hook(ctx);
      await hook(ctx);
      controller.abort(new Error("cancelled"));
      await expect(hook(ctx)).rejects.toThrow("cancelled");
      expect(access).not.toHaveBeenCalled();
      expect(state).toEqual(before);
    },
  );

  it("leaves the old owner intact across deactivate then a failed upgrade", async () => {
    const { ctx, access, state, before } = lifecycle();
    await deactivate(ctx);
    expect(state).toStrictEqual(before);
    ctx.app.id = "wrong-app";
    await expect(upgrade(ctx)).rejects.toThrow("inert");
    expect(state).toStrictEqual(before);
    expect(access).not.toHaveBeenCalled();
  });

  it.each(["missing", "active"])(
    "rejects a %s candidate before accessing the incumbent",
    async (fault) => {
      const { ctx, access, state, before } = lifecycle();
      const definitions = manifest.definitions;
      const key = "moonsleep.supply_operations.turn_v1";
      const original = definitions[key];
      try {
        if (fault === "missing") Reflect.deleteProperty(definitions, key);
        else definitions[key] = { ...original, status: "active" };
        await expect(upgrade(ctx)).rejects.toThrow("inert");
      } finally {
        definitions[key] = original;
      }
      expect(access).not.toHaveBeenCalled();
      expect(state).toStrictEqual(before);
    },
  );
});

type Name = keyof typeof manifest.definitions;
const intake = "moonsleep.supply_operations.intake_v1";
const situation = "moonsleep.supply_operations.build_situation_v1";
const events = "moonsleep.supply_operations.agent_events_v1";
const agent = "moonsleep.supply_operations.agent_turn_v1";
const turn = "moonsleep.supply_operations.turn_v1";
const config = { situation_job_id: "builder", turn_job_id: "reader", decision_job_id: "review" };
const sessionId = "session:moonsleep-supply-operations:main";
const send = { deliver: false, sessionId, runContext: { no_effect: true } };

function dispatch(name: Name, method: string, params: Record<string, unknown>, jobName = name) {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const handler = supplyJob(name, (ctx) => ctx.invoke(method, params));
  const result = handler({
    job: { id: "self", name: jobName, config },
    invoke,
  } as unknown as JobScriptContext);
  return { invoke, result };
}

describe("Supply worker dispatch", () => {
  it.each([
    [intake, "intake_batch", "self"],
    [intake, "message_admitted", "builder"],
    [situation, "situation_ready", "reader"],
    [situation, "situation_reread", "reader"],
    [events, "agent_events", "reader"],
    [agent, "agent_turn", "review"],
  ] as const)(
    "allows only the configured child and key for %s / %s",
    async (name, trigger, job_id) => {
      const params = {
        job_id,
        trigger_source: "moonsleep_supply_" + trigger,
        idempotency_key: "key",
      };
      const allowed = dispatch(name, "jobs.invoke", params);
      await allowed.result;
      expect(allowed.invoke.mock.calls).toEqual([["jobs.invoke", params]]);
      for (const patch of [
        { job_id: "other" },
        { trigger_source: "other" },
        { idempotency_key: "  " },
      ]) {
        const { result, invoke } = dispatch(name, "jobs.invoke", { ...params, ...patch });
        await expect(result).rejects.toThrow("Unrecognized supply admission");
        expect(invoke).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["jobs.effects.perform", {}],
    ["jobs.update", { status: "active" }],
    ["gmail.send", { approved: true }],
    [
      "jobs.invoke",
      {
        job_id: "reader",
        trigger_source: "moonsleep_supply_situation_ready",
        idempotency_key: "x",
      },
    ],
    ["agents.sessions.history", { session_id: "foreign" }],
    ["agents.sessions.send", { ...send, deliver: true }],
    ["agents.sessions.send", { ...send, sessionId: "foreign" }],
    ["agents.sessions.send", { ...send, runContext: { no_effect: false } }],
    ["agents.sessions.send", { ...send, runContext: {} }],
    ["moonsleep.supply_operations.inspect", { focus: "stock" }],
  ] as const)("blocks unexpected or effectful %s before dispatch", async (method, params) => {
    const { result, invoke } = dispatch(turn, method, params);
    await expect(result).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects a valid reader request under another job name", async () => {
    const { result, invoke } = dispatch(turn, "agents.sessions.send", send, agent);
    await expect(result).rejects.toThrow("name mismatch");
    expect(invoke).not.toHaveBeenCalled();
  });
});
