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

const turn = "moonsleep.customer_operations.agent_turn_v1";
const review = "moonsleep.customer_operations.daily_review_v1";
const watch = "moonsleep.customer_operations.watch_open_loops_v1";
const inspect = "moonsleep.customer_operations.inspect";
const approve = "moonsleep.customer_operations.approve";
const binding = ["agents.sessions.bound.ensure", "agents.sessions.bound.list"];
const ownerMethods = [
  ...binding,
  "agents.sessions.bound.get",
  "agents.sessions.workspace.check",
  "agents.sessions.workspace.outbox",
  "agents.sessions.workspace.prepare",
  "agents.sessions.workspace.read_marker",
].sort();
const scheduled: JobName[] = [
  watch,
  review,
  "moonsleep.customer_operations.cohort_timing_poll_v1",
  "moonsleep.customer_operations.node_counts_poll_v1",
  "moonsleep.customer_operations.shopify_poll_v1",
  "moonsleep.customer_operations.agent_events_v1",
];
const names: JobName[] = [
  ...scheduled,
  intake,
  investigation,
  turn,
  "moonsleep.customer_operations.build_situation_v1",
  "moonsleep.customer_operations.close_loops_v1",
  "moonsleep.customer_operations.agent_draft_v1",
];

describe("inactive Customer worker boundaries", () => {
  it("pins every route, scheduled owner and empty subscription set", () => {
    expect(Object.keys(work.jobs).sort()).toEqual(names.toSorted());
    expect(names.filter((name) => "schedule" in work.jobs[name])).toEqual(scheduled);
    expect(work.subscriptions).toEqual([]);
    const plan = structuredClone(work);
    Object.assign(plan, { subscriptions: [{ job: intake }] });
    expect(() => validateRuntimeWork(plan)).toThrow(/unexpected runtime work/);
    plan.subscriptions = [];
    plan.paired_intake_subscription_count = 0;
    expect(() => validateRuntimeWork(plan)).toThrow(/unexpected runtime work/);
  });

  it("leaves the incumbent untouched when an upgrade attempts to grant approval", async () => {
    const invoke = vi.fn(() => { throw new Error("unexpected lifecycle write"); });
    const ctx = {
      app: { id: manifest.id },
      abortSignal: new AbortController().signal,
      invoke,
      nex: new Proxy({}, { get: invoke }),
    };
    const before = structuredClone(work);
    const grants = work.jobs[turn].runtime_method_allowlist;
    work.jobs[turn].runtime_method_allowlist = [...grants, approve].sort();
    try {
      await expect(upgrade(ctx)).rejects.toThrow(/unsafe worker grant/);
    } finally {
      work.jobs[turn].runtime_method_allowlist = grants;
    }
    await deactivate(ctx);
    expect(invoke).not.toHaveBeenCalled();
    expect(work).toEqual(before);
  });

  it.each(names)("%s refuses approval grants, injected decisions and excess host scope", async (name) => {
    const expected = name === turn ? ownerMethods : name === review || name === investigation ? binding : [];
    const job = work.jobs[name];
    expect("required_host_methods" in job ? job.required_host_methods : []).toEqual(expected);
    const plan = structuredClone(work);
    plan.jobs[name].runtime_method_allowlist = [...job.runtime_method_allowlist, approve].sort();
    expect(() => validateRuntimeWork(plan)).toThrow(/unsafe worker grant/);
    plan.jobs[name].runtime_method_allowlist = [...job.runtime_method_allowlist];
    Object.assign(plan.jobs[name], { required_host_methods: [...expected, approve].sort() });
    expect(() => validateRuntimeWork(plan)).toThrow(/unsafe worker grant/);

    const invoke = vi.fn();
    const ctx = {
      job: { name, id: name, config: { role_config_id: "inspect" } },
      abortSignal: new AbortController().signal,
      invoke,
    } as unknown as JobScriptContext;
    for (const key of ["approved_by", "decided_by", "approval", "approve", "vector"]) {
      await expect(execute({ ...ctx, input: { [key]: false } })).rejects.toThrow(/cannot approve/);
    }
    const call = scopedInvoke(name, ctx);
    for (const method of ownerMethods.filter((id) => !expected.includes(id))) {
      await expect(call(method, {})).rejects.toThrow(/refused runtime method/);
    }
    if (name !== investigation) {
      await expect(
        call("agents.dispatch", { role_config_id: "inspect", tool_allowlist: [inspect] }),
      ).rejects.toThrow(/refused runtime method/);
    }
    for (const deliver of [undefined, true, "false", 0]) {
      await expect(call("agents.sessions.send", { deliver })).rejects.toThrow(/refused/);
    }
    for (const job_id of ["other", "", null, 42]) {
      await expect(call("jobs.invoke", { job_id })).rejects.toThrow(/refused|unbound/);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("permits exactly one inspect tool on the configured investigator role", async () => {
    const invoke = vi.fn();
    const ctx = {
      job: { config: { role_config_id: "inspect" } },
      invoke,
    } as unknown as JobScriptContext;
    const call = scopedInvoke(investigation, ctx);
    for (const tool_allowlist of [
      undefined,
      inspect,
      [],
      [approve],
      [inspect, inspect],
      [inspect, approve],
    ]) {
      await expect(call("agents.dispatch", { role_config_id: "inspect", tool_allowlist })).rejects.toThrow(
        /inspect-only/,
      );
    }
    await expect(call("agents.dispatch", { tool_allowlist: [inspect] })).rejects.toThrow(/inspect-only/);
    for (const method of ["jobs.invoke", "jobs.runs.get"]) {
      await expect(scopedInvoke(watch, ctx)(method, { job_id: "situation" })).rejects.toThrow(/refused/);
    }
    expect(invoke).not.toHaveBeenCalled();
    const allowed = { role_config_id: "inspect", tool_allowlist: [inspect] };
    await call("agents.dispatch", allowed);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("agents.dispatch", allowed);
  });
});
