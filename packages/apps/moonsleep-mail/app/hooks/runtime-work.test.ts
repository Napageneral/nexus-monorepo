import { describe, expect, it, vi } from "vitest";
import manifest from "../app.nexus.json" with { type: "json" };
import activate from "./activate.js";
import deactivate from "./deactivate.js";
import install from "./install.js";
import uninstall from "./uninstall.js";
import upgrade from "./upgrade.js";

const names = Object.keys(manifest.definitions.mailJobs);
const classifier = "moonsleep.communications.gmail_classifier_v1";

function fixture() {
  const jobs = names.map((name, i) => ({
    name,
    id: "existing-" + i,
    status: i === 0 ? "inactive" : "active",
    script_path: "internal://existing-" + i,
  }));
  const id = jobs.find((job) => job.name === classifier)!.id;
  const state = {
    jobs,
    schedules: [{ job_definition_id: id, enabled: 0 }],
    subscriptions: [{ job_definition_id: id, enabled: 0 }],
  };
  const triggers = (field: "schedules" | "subscriptions") => ({
    list: vi.fn(async (query: Record<string, unknown>) => {
      expect(query).toMatchObject({ enabled: true, limit: 1, offset: 0 });
      return {
        [field]: state[field].filter(
          (row) => row.job_definition_id === query.job_definition_id && row.enabled === 1,
        ),
      };
    }),
  });
  const nex = {
    jobs: {
      list: vi.fn(
        async ({ offset }: Record<string, unknown>): Promise<unknown> => ({
          payload: {
            page_full: Number(offset) < 2000,
            jobs: offset === 0 ? [{ name: "other" }] : offset === 1000 ? jobs : [],
          },
        }),
      ),
    },
    schedules: triggers("schedules"),
    events: { subscriptions: triggers("subscriptions") },
  };
  return { ctx: { app: { id: manifest.id }, nex }, state, id };
}

describe("inert lifecycle", () => {
  it("registers nothing on a fresh install or activation", async () => {
    const { ctx } = fixture();
    ctx.nex.jobs.list.mockResolvedValue({ page_full: false, jobs: [] });
    await install(ctx);
    await activate(ctx);
    expect(ctx.nex.events.subscriptions.list).not.toHaveBeenCalled();
    expect(ctx.nex.schedules.list).not.toHaveBeenCalled();
  });

  it("preserves every definition and dormant trigger through repeated lifecycle calls", async () => {
    const { ctx, state, id } = fixture();
    const before = structuredClone(state);
    for (const hook of [install, activate, deactivate, upgrade, activate, deactivate, uninstall]) {
      await hook(ctx);
      await hook(ctx);
      expect(state).toEqual(before);
    }
    expect(ctx.nex.events.subscriptions.list).toHaveBeenCalledWith(
      expect.objectContaining({ job_definition_id: id, enabled: true }),
    );
    expect(ctx.nex.jobs.list).toHaveBeenCalledWith({ limit: 1000, offset: 2000 });
  });

  it("leaves the original state intact when upgrade fails after old deactivate", async () => {
    const { ctx, state } = fixture();
    const before = structuredClone(state);
    await deactivate(ctx);
    ctx.nex.events.subscriptions.list.mockRejectedValueOnce(new Error("reader failed"));
    await expect(upgrade(ctx)).rejects.toThrow("reader failed");
    expect(state).toEqual(before);
    await activate(ctx);
    expect(state).toEqual(before);
  });

  it.each(["schedules", "subscriptions"] as const)(
    "refuses enabled %s without editing the owner",
    async (field) => {
      const { ctx, state } = fixture();
      state[field][0].enabled = 1;
      const before = structuredClone(state);
      await expect(activate(ctx)).rejects.toThrow(classifier);
      await deactivate(ctx);
      await uninstall(ctx);
      expect(state).toEqual(before);
    },
  );

  it("rejects ambiguous definitions, incomplete reads and wrong app identity", async () => {
    const { ctx, state } = fixture();
    state.jobs.push({ ...state.jobs[0], id: "duplicate" });
    await expect(install(ctx)).rejects.toThrow("Ambiguous");
    ctx.nex.jobs.list.mockResolvedValue({ page_full: true, jobs: [{ name: "unrelated" }] });
    await expect(install(ctx)).rejects.toThrow("page bound");
    ctx.nex.jobs.list.mockResolvedValue({});
    await expect(upgrade(ctx)).rejects.toThrow("Invalid Nex jobs");
    await expect(activate({ ...ctx, app: { id: "other" } })).rejects.toThrow("identity");
  });
});
