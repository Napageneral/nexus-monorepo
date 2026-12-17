import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import install from "./install.js";
import activate from "./activate.js";
import deactivate from "./deactivate.js";
import upgrade from "./upgrade.js";
import uninstall from "./uninstall.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
const inactive = "moonsleep.claims.gmail_relevance_backfill_v1";
const staged = manifest["x-claims"];
const hooks = { install, activate, deactivate, upgrade, uninstall };

describe("NX-P21 stage 1", () => {
  it("offers no trigger, storage, method or enabled definition", () => {
    expect(Object.keys(staged.jobs)).toHaveLength(5);
    expect(staged.jobs[inactive].status).toBe("inactive");
    for (const job of Object.values<{ status: string }>(staged.jobs)) {
      expect(job.status).toBe("inactive");
    }
    expect(staged.schedules).toEqual([]);
    expect(staged.subscriptions).toEqual([]);
    for (const field of ["methods", "handler", "storage", "services", "jobs", "schedules", "subscriptions"]) {
      expect(manifest).not.toHaveProperty(field);
    }
  });

  it.each(Object.entries(hooks))("%s cannot change the previous owner, even on failure", async (_, hook) => {
    // A runtime read is already a failure. No definitions can be created, updated or
    // deleted, even on a blank installation or with internal definitions hidden.
    const access = vi.fn(() => { throw new Error("unexpected runtime access"); });
    const ctx = { app: { id: "moonsleep-claims" }, get nex() { return access(); } };
    await hook(ctx);
    await hook(ctx);
    await expect(hook({ app: { id: "other" } })).rejects.toThrow("Unexpected");
    const invalid = structuredClone(manifest);
    invalid["x-claims"].jobs[inactive].status = "active";
    vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify(invalid));
    await expect(hook(ctx)).rejects.toThrow("Unexpected");
    await hook(ctx);
    expect(access).not.toHaveBeenCalled();
  });

  it("fails closed when an upgrade adds an owner grant or subscription", async () => {
    const ctx = { app: { id: manifest.id } };
    for (const mutate of [
      () => ({ ...staged, subscriptions: [{ enabled: true }] }),
      () => {
        const copy = structuredClone(staged);
        copy.jobs[inactive].runtime_method_allowlist.push("objects.get");
        return copy;
      },
    ]) {
      vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify({ ...manifest, "x-claims": mutate() }));
      await expect(upgrade(ctx)).rejects.toThrow("Unexpected");
    }
  });
});
