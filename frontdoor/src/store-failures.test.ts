import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutoProvisionStore } from "./autoprovision-store.js";
import { FrontdoorStore } from "./frontdoor-store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "frontdoor-store-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

for (const Store of [AutoProvisionStore, FrontdoorStore]) {
  it(`${Store.name} tolerates existing columns but propagates other migration failures`, () => {
    const file = join(dir, "test.db");
    new Store(file).close();
    new Store(file).close();
    const exec = DatabaseSync.prototype.exec;
    const failure = new Error("database is locked");
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.startsWith("ALTER TABLE")) throw failure;
      return exec.call(this, sql);
    });
    expect(() => new Store(file)).toThrow(failure);
  });
}

it("reports malformed plan limits without leaking values or losing stored overrides", () => {
  const store = new FrontdoorStore(join(dir, "test.db"));
  try {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(store, "getAppSubscription").mockReturnValue({
      accountId: "a", appId: "app", planId: "p", status: "active", provider: "test",
      createdAtMs: 0, updatedAtMs: 0,
    });
    const plan = {
      planId: "p", productId: "app", displayName: "Plan", priceMonthly: 0,
      isDefault: true, sortOrder: 1, limitsJson: "{private",
    };
    vi.spyOn(store, "getProductPlan").mockReturnValue(plan);
    vi.spyOn(store, "getAccountEntitlements").mockReturnValue({ cap: "5" });
    const write = vi.spyOn(store, "setAccountEntitlement").mockImplementation(() => {});
    store.syncEntitlementsFromPlan("a", "app", "p");
    expect(write).not.toHaveBeenCalled();
    expect(store.resolveAccountEntitlements("a", "app")?.entitlements).toEqual({ cap: "5" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    plan.limitsJson = '{"cap":1,"extra":false,"skip":null}';
    store.syncEntitlementsFromPlan("a", "app", "p");
    expect(write).toHaveBeenCalledTimes(2);
    expect(store.resolveAccountEntitlements("a", "app")?.entitlements).toEqual({ cap: "5", extra: "false" });
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});
