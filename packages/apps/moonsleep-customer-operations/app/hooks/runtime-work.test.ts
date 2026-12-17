import { describe, expect, it, vi } from "vitest";
import install from "./install.js";
import activate from "./activate.js";
import deactivate from "./deactivate.js";
import upgrade from "./upgrade.js";
import uninstall from "./uninstall.js";
import { validateRuntimeWork, scopedInvoke, work, type JobName } from "./runtime-work.js";
import { decisionIdentity } from "../jobs/decision.js";
import execute from "../jobs/index.js";
import type { JobScriptContext } from "../jobs/runtime.js";
import methods from "../methods/index.js";
import manifest from "../app.nexus.json" with { type: "json" };

const investigation = "moonsleep.customer_operations.investigate_no_effect_v1";
const intake = "moonsleep.customer_operations.intake_v1";

describe("NX-P21 stage 1 lifecycle", () => {
  const hooks = { install, activate, deactivate, upgrade, uninstall };
  it.each(Object.entries(hooks))(
    "%s preserves the incumbent on repeat, refusal and cancellation",
    async (_, hook) => {
      const calls = vi.fn(() => {
        throw new Error("no runtime work belongs to this package");
      });
      const abort = new AbortController();
      const ctx = {
        app: { id: manifest.id },
        abortSignal: abort.signal,
        invoke: calls,
        nex: new Proxy({}, { get: calls }),
      };
      await hook(ctx);
      await hook(ctx);
      await expect(hook({ ...ctx, app: { id: "other" } })).rejects.toThrow(/owner/);
      abort.abort(new Error("cancelled"));
      await expect(hook(ctx)).rejects.toThrow(/cancelled/);
      expect(calls).not.toHaveBeenCalled();
    },
  );

  it("does not take over intake, schedules, subscriptions, or expose an action method", async () => {
    expect(Object.keys(work.jobs)).toHaveLength(12);
    expect(Object.values(work.jobs).every((job) => job.status === "inactive")).toBe(true);
    const schedules = Object.values(work.jobs).flatMap((job) =>
      "schedule" in job ? [job.schedule] : [],
    );
    expect(schedules).toHaveLength(6);
    expect(schedules.every((s) => s.enabled === false)).toBe(true);
    expect(work).toMatchObject({ subscriptions: [], paired_intake_subscription_count: 8 });
    expect(Object.keys(methods)).toEqual(Object.keys(manifest.methods));
    await expect(methods["moonsleep-customer-operations.healthcheck"]()).resolves.toMatchObject({
      stage: "inert",
      registered_by_package: false,
      provider_write_authority: false,
    });
  });

  it("rejects active definitions, enabled schedules and unexpected job grants", () => {
    const plan = structuredClone(work);
    plan.jobs[intake].status = "active";
    expect(() => validateRuntimeWork(plan)).toThrow();
    plan.jobs[intake].status = "inactive";
    plan.jobs["moonsleep.customer_operations.daily_review_v1"].schedule.enabled = true;
    expect(() => validateRuntimeWork(plan)).toThrow();
    plan.jobs["moonsleep.customer_operations.daily_review_v1"].schedule.enabled = false;
    plan.jobs[investigation].runtime_method_allowlist.push("commitments.create");
    expect(() => validateRuntimeWork(plan)).toThrow();
    plan.jobs[investigation].runtime_method_allowlist.pop();
    plan.jobs[investigation].runtime_method_allowlist.push("jobs.invoke");
    expect(() => validateRuntimeWork(plan)).toThrow();
  });
});

describe("worker and operator authority", () => {
  const invoke = vi.fn();
  const ctx = {
    job: {
      id: "intake",
      name: intake,
      config: { role_config_id: "inspect", situation_job_id: "situation" },
    },
    abortSignal: new AbortController().signal,
    input: {},
    invoke,
  } as unknown as JobScriptContext;

  it.each(Object.keys(work.jobs))(
    "%s has no approval, provider, or live duty writer",
    async (name) => {
      const call = scopedInvoke(name as JobName, ctx);
      for (const method of [
        "commitments.create",
        "moonsleep.customer_operations.approve",
        "moonsleep.customer_operations.brief.publish",
        "gmail.send",
        "jobs.update",
        "schedules.create",
      ]) {
        await expect(call(method, {})).rejects.toThrow(/refused/);
      }
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it("denies tool expansion, foreign roles, external delivery and cross-job invocation", async () => {
    const call = scopedInvoke(investigation, ctx);
    await expect(call("memory.evidence.observations.commit", {})).rejects.toThrow(/refused/);
    await expect(call("agents.sessions.send", { deliver: true })).rejects.toThrow(/delivery/);
    await expect(
      call("agents.dispatch", { role_config_id: "inspect", tool_allowlist: ["*"] }),
    ).rejects.toThrow(/inspect-only/);
    await expect(
      call("agents.dispatch", {
        role_config_id: "other",
        tool_allowlist: ["moonsleep.customer_operations.inspect"],
      }),
    ).rejects.toThrow(/inspect-only/);
    await expect(scopedInvoke(intake, ctx)("jobs.invoke", { job_id: "refund" })).rejects.toThrow(
      /unbound/,
    );
    await expect(
      execute({ ...ctx, input: { decided_by: "operator", vector: "customer_send" } }),
    ).rejects.toThrow(/cannot approve/);
    await expect(
      execute({ ...ctx, job: { ...ctx.job, config: { DATABASE_URL: "forbidden" } } }),
    ).rejects.toThrow(/credentials/);
    await expect(execute({ ...ctx, job: { ...ctx.job, name: "constructor" } })).rejects.toThrow(
      /unknown/,
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keys one decision by run across all vectors, never by operator, note or attempt", () => {
    const run = {
      id: "r1",
      status: "completed",
      proposal: { status: "pending_review" },
      existingDecisionId: null,
    };
    const request = { run_id: "r1", vector: "semantic", decided_by: "operator" };
    for (const vector of ["semantic", "operational", "customer_send", "reject"]) {
      expect(decisionIdentity(run, { ...request, vector }, "operator")).toEqual({
        platform: "nex-derived",
        connection_id: "nex-internal-derived",
        provider_account_ref: "moonsleep.customer_operations",
        provider_record_id: "decision:r1",
      });
    }
    for (const change of [
      { vector: "execute" },
      { run_id: "other" },
      { decided_by: "" },
      { decided_by: "impostor" },
      { vector: "brief_revision" },
    ]) {
      expect(() => decisionIdentity(run, { ...request, ...change }, "operator")).toThrow();
    }
    for (const change of [
      { status: "queued" },
      { existingDecisionId: "decided" },
      { proposal: {} },
    ]) {
      expect(() => decisionIdentity({ ...run, ...change }, request, "operator")).toThrow();
    }
  });
});
