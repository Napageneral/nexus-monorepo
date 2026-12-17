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
    const { ctx, access } = lifecycle();
    await deactivate(ctx);
    ctx.app.id = "wrong-app";
    await expect(upgrade(ctx)).rejects.toThrow("inert");
    expect(access).not.toHaveBeenCalled();
  });

  it.each([
    ["jobs.effects.perform", {}],
    ["jobs.update", { status: "active" }],
    ["gmail.send", { approved: true }],
    [
      "jobs.invoke",
      { job_id: "other", trigger_source: "moonsleep_supply_situation_ready", idempotency_key: "x" },
    ],
    ["agents.sessions.send", { deliver: true, runContext: { no_effect: true } }],
    [
      "agents.sessions.send",
      {
        deliver: false,
        sessionId: "session:moonsleep-supply-operations:main",
        runContext: { no_effect: false },
      },
    ],
  ] as const)("blocks unexpected or effectful %s calls before dispatch", async (method, params) => {
    const name =
      method === "jobs.invoke"
        ? "moonsleep.supply_operations.build_situation_v1"
        : "moonsleep.supply_operations.turn_v1";
    const handler = supplyJob(name, (ctx) => ctx.invoke(method, params));
    const invoke = vi.fn();
    await expect(
      handler({
        job: { name, config: { turn_job_id: "reviewed" } },
        invoke,
      } as unknown as JobScriptContext),
    ).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
