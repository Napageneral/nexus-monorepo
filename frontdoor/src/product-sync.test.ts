import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FrontdoorStore } from "./frontdoor-store.js";
import { syncProductFromManifest } from "./product-sync.js";

const AIX_MANIFEST_PATH = path.resolve(import.meta.dirname, "../../packages/apps/aix/app/app.nexus.json");

describe("syncProductFromManifest", () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target) {
        await rm(target, { recursive: true, force: true });
      }
    }
  });

  it("ingests the AIX app manifest into the frontdoor product catalog", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "frontdoor-product-sync-aix-"));
    cleanupPaths.push(tempDir);
    const storePath = path.join(tempDir, "frontdoor.db");
    const store = new FrontdoorStore(storePath);
    try {
      const result = await syncProductFromManifest(store, AIX_MANIFEST_PATH);
      expect(result.appId).toBe("aix");
      expect(result.productsUpserted).toBe(1);

      const product = store.getProduct("aix");
      expect(product).not.toBeNull();
      expect(product?.displayName).toBe("AIX");
      expect(product?.tagline).toBe("Collect and archive distributed AI session history");
      expect(product?.accentColor).toBe("#0f766e");
    } finally {
      store.close();
    }
  });

  describe("plan manifest", () => {
    let store: FrontdoorStore;
    let manifestPath: string;
    const first = { id: "basic", displayName: "Updated Basic", priceMonthly: 23, priceYearly: 230 };
    const second = { id: "pro", displayName: "Updated Pro" };

    beforeEach(async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "frontdoor-product-plans-"));
      cleanupPaths.push(dir);
      manifestPath = path.join(dir, "app.nexus.json");
      store = new FrontdoorStore(path.join(dir, "frontdoor.db"));
      store.upsertProduct({ productId: "app", displayName: "Original", manifestVersion: "1" });
      for (const [index, planId] of ["basic", "pro"].entries()) {
        store.upsertProductPlan({
          productId: "app",
          planId,
          displayName: planId,
          priceMonthly: 10 + index,
          priceYearly: 100 + index,
          stripePriceIdMonthly: `${planId}-monthly`,
          stripePriceIdYearly: `${planId}-yearly`,
          isDefault: index === 0,
          sortOrder: index,
        });
      }
      return () => store.close();
    });

    async function sync(plans?: unknown) {
      const manifest = { id: "app", displayName: "Updated", version: "2", product: { plans } };
      await writeFile(manifestPath, JSON.stringify(manifest));
      return syncProductFromManifest(store, manifestPath);
    }

    it.each<[string, unknown]>([
      ["missing name", [first, { id: "pro" }]],
      ["blank names", [first, { id: "pro", displayName: " ", name: "\t" }]],
      ["non-string name", [first, { id: "pro", name: 123 }]],
      ["null row", [first, null]],
      ["primitive row", [first, "private"]],
      ["array row", [first, []]],
      ["missing ID", [first, { name: "Pro" }]],
      ["blank ID", [first, { ...second, id: " " }]],
      ["null byte in ID", [first, { ...second, id: "pro\0suffix" }]],
      ["non-string ID", [first, { ...second, id: 1 }]],
      ["duplicate ID", [first, { ...second, id: "basic" }]],
      ["padded duplicate ID", [first, { ...second, id: " basic " }]],
      ["object instead of array", {}],
      ["string instead of array", "bad"],
      ["null instead of array", null],
      ["invalid monthly price", [first, { ...second, priceMonthly: {} }]],
      ["invalid yearly price", [first, { ...second, priceYearly: [] }]],
      ["invalid price object", [first, { ...second, price: [] }]],
      ["invalid interval", [first, { ...second, price: { amount: 100, interval: {} } }]],
      ["invalid features", [first, { ...second, features: [{}] }]],
      ["invalid limits", [first, { ...second, limits: [] }]],
      ["invalid entitlements", [first, { ...second, entitlements: "private" }]],
      ["invalid nested price", [first, { ...second, price: { amount: "private", interval: "year" } }]],
      ["unsafe integer", [first, { ...second, priceMonthly: Number.MAX_SAFE_INTEGER + 1 }]],
      ["invalid sort order", [first, { ...second, sortOrder: {} }]],
      ["invalid default", [first, { ...second, isDefault: "false" }]],
    ])("rejects %s without changing the catalog", async (_, plans) => {
      const product = store.getProduct("app");
      const activePlans = store.listProductPlans("app");
      await expect(sync(plans)).rejects.toThrow(/^product\.plans/);
      expect(store.getProduct("app")).toEqual(product);
      expect(store.listProductPlans("app")).toEqual(activePlans);
    });

    it("identifies the invalid row without echoing its contents", async () => {
      const id = "private\n".repeat(1000);
      await expect(sync([first, { id }])).rejects.toThrow(/^product\.plans\[1\] requires a nonblank displayName or name$/);
    });

    it("accepts name aliases and nested prices while preserving operator Stripe IDs", async () => {
      const result = await sync([
        { ...first, price: { interval: "month", amount: 25 } },
        { id: "pro", name: "Pro", priceMonthly: 50, price: { interval: "year", amount: 500 } },
      ]);
      expect(result).toMatchObject({ productsUpserted: 1, plansUpserted: 2, plansArchived: 0 });
      expect(store.getProduct("app")?.displayName).toBe("Updated");
      expect(store.getProductPlan("basic")).toMatchObject({
        displayName: "Updated Basic", priceMonthly: 25, priceYearly: 230, status: "active",
        stripePriceIdMonthly: "basic-monthly", stripePriceIdYearly: "basic-yearly",
      });
      expect(store.getProductPlan("pro")).toMatchObject({
        displayName: "Pro", priceMonthly: 50, priceYearly: 500, status: "active",
        stripePriceIdMonthly: "pro-monthly", stripePriceIdYearly: "pro-yearly",
      });
    });

    it("archives only the removed plan", async () => {
      expect(await sync([first])).toMatchObject({ plansUpserted: 1, plansArchived: 1 });
      expect(store.getProductPlan("basic")).toMatchObject({ priceMonthly: 23, status: "active" });
      expect(store.getProductPlan("pro")?.status).toBe("archived");
    });

    it("archives all plans for an explicit empty list", async () => {
      expect(await sync([])).toMatchObject({ plansUpserted: 0, plansArchived: 2 });
      expect(store.listProductPlans("app").map((plan) => plan.status)).toEqual(["archived", "archived"]);
    });

    it("accepts a product with plans omitted", async () => {
      expect(await sync()).toMatchObject({ productsUpserted: 1, plansUpserted: 0 });
    });
  });
});
