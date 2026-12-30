import { describe, expect, it, vi } from "vitest";
import {
  loadInstalledApps,
  loadInstalledAppMethods,
  type InstalledApp,
  type InstalledAppMethod,
} from "./apps.ts";

function createState(request: (method: string, params?: unknown) => Promise<unknown>) {
  return {
    client: {
      request: request as <T>(method: string, params?: unknown) => Promise<T>,
    },
    connected: true,
    appsLoading: false,
    appsError: null as string | null,
    installedApps: [] as InstalledApp[],
    selectedAppId: "",
    appMethodsLoading: false,
    appMethodsError: null as string | null,
    appMethods: [] as InstalledAppMethod[],
  };
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function pendingReads() {
  const first = deferred();
  const latest = deferred();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
  return { state: createState(request), first, latest };
}

describe("apps controller", () => {
  it("loads installed apps and the selected app methods", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      switch (method) {
        case "apps.list":
          return {
            apps: [
              { id: "crm", display_name: "CRM", version: "1.0.0" },
              { id: "support", display_name: "Support", version: "1.2.0" },
            ],
          };
        case "apps.methods":
          expect(params).toEqual({ id: "crm" });
          return {
            methods: [{ name: "contacts.sync", action: "write", description: "Sync contacts" }],
          };
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const state = createState(request);
    await loadInstalledApps(state);

    expect(request.mock.calls).toEqual([
      ["apps.list", {}],
      ["apps.methods", { id: "crm" }],
    ]);
    expect(state.selectedAppId).toBe("crm");
    expect(state.installedApps).toHaveLength(2);
    expect(state.appMethods).toHaveLength(1);
  });

  it("loads methods for a selected app", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method !== "apps.methods") {
        throw new Error(`unexpected method: ${method}`);
      }
      expect(params).toEqual({ id: "crm" });
      return {
        methods: [{ name: "contacts.sync", action: "write" }],
      };
    });

    const state = createState(request);
    await loadInstalledAppMethods(state, "crm");

    expect(state.selectedAppId).toBe("crm");
    expect(state.appMethods).toEqual([{ name: "contacts.sync", action: "write" }]);
  });

  it("shows loading, reports a failure, and clears the error on retry", async () => {
    const { state, first, latest } = pendingReads();
    const load = loadInstalledAppMethods(state, " crm ");
    expect(state.selectedAppId).toBe("crm");
    expect(state.appMethodsLoading).toBe(true);
    first.reject(new Error("unavailable"));
    await load;
    expect(state.appMethodsError).toBe("unavailable");
    expect(state.appMethodsLoading).toBe(false);

    const refresh = loadInstalledAppMethods(state, "crm");
    expect(state.appMethodsError).toBeNull();
    expect(state.appMethodsLoading).toBe(true);
    latest.resolve({ methods: [{ name: "contacts.sync" }] });
    await refresh;
    expect(state.appMethods).toEqual([{ name: "contacts.sync" }]);
    expect(state.appMethodsLoading).toBe(false);
  });

  it.each(["support", "crm"])("keeps %s methods when the first crm read finishes last", async (id) => {
    const { state, first, latest } = pendingReads();
    const old = loadInstalledAppMethods(state, "crm");
    const load = loadInstalledAppMethods(state, id);
    latest.resolve({ methods: [{ name: "latest" }] });
    await load;
    first.resolve({ methods: [{ name: "old" }] });
    await old;
    expect(state).toMatchObject({
      selectedAppId: id,
      appMethods: [{ name: "latest" }],
      appMethodsError: null,
      appMethodsLoading: false,
    });
  });

  it("ignores a late crm failure after support loads", async () => {
    const { state, first, latest } = pendingReads();
    const old = loadInstalledAppMethods(state, "crm");
    const load = loadInstalledAppMethods(state, "support");
    latest.resolve({ methods: [{ name: "tickets.list" }] });
    await load;
    first.reject(new Error("crm failed"));
    await old;
    expect(state).toMatchObject({
      selectedAppId: "support",
      appMethods: [{ name: "tickets.list" }],
      appMethodsError: null,
      appMethodsLoading: false,
    });
  });

  it.each(["success", "failure"])("keeps the support error after a late crm %s", async (outcome) => {
    const { state, first, latest } = pendingReads();
    const old = loadInstalledAppMethods(state, "crm");
    const load = loadInstalledAppMethods(state, "support");
    latest.reject(new Error("support failed"));
    await load;
    if (outcome === "success") first.resolve({ methods: [{ name: "old" }] });
    else first.reject(new Error("crm failed"));
    await old;
    expect(state).toMatchObject({
      selectedAppId: "support",
      appMethods: [],
      appMethodsError: "support failed",
      appMethodsLoading: false,
    });
  });

  it.each(["success", "failure"])(
    "keeps the second crm read loading after an earlier crm %s and a support response",
    async (outcome) => {
      const first = deferred();
      const middle = deferred();
      const latest = deferred();
      const request = vi.fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(middle.promise)
        .mockReturnValueOnce(latest.promise);
      const state = createState(request);
      const old = loadInstalledAppMethods(state, "crm");
      const support = loadInstalledAppMethods(state, "support");
      const load = loadInstalledAppMethods(state, "crm");
      if (outcome === "success") first.resolve({ methods: [{ name: "old" }] });
      else first.reject(new Error("old failure"));
      middle.resolve({ methods: [{ name: "tickets.list" }] });
      await Promise.all([old, support]);
      expect(state).toMatchObject({
        selectedAppId: "crm",
        appMethods: [],
        appMethodsError: null,
        appMethodsLoading: true,
      });
      latest.resolve({ methods: [{ name: "contacts.sync" }] });
      await load;
      expect(state.appMethods).toEqual([{ name: "contacts.sync" }]);
      expect(state.appMethodsLoading).toBe(false);
    },
  );

  describe.each(["clear selection", "empty list", "replace client"])("%s", (change) => {
    it.each(["success", "failure"])("discards a late %s", async (outcome) => {
      const first = deferred();
      const request = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ apps: [] });
      const state = createState(request);
      const old = loadInstalledAppMethods(state, "crm");
      if (change === "replace client") {
        state.client = { request: vi.fn() };
      } else {
        if (change === "clear selection") await loadInstalledAppMethods(state, "  ");
        else await loadInstalledApps(state);
        expect(state.appMethodsLoading).toBe(false);
      }
      if (outcome === "success") first.resolve({ methods: [{ name: "old" }] });
      else first.reject(new Error("old failure"));
      await old;
      expect(state).toMatchObject({
        selectedAppId: change === "replace client" ? "crm" : "",
        appMethods: [],
        appMethodsError: null,
        appMethodsLoading: false,
      });
    });
  });

  it("does not let a previous client's app list replace the current selection", async () => {
    const list = deferred();
    const state = createState(() => list.promise);
    const old = loadInstalledApps(state);
    state.client = createState(async () => ({ methods: [{ name: "tickets.list" }] })).client;
    await loadInstalledAppMethods(state, "support");
    list.resolve({ apps: [{ id: "crm" }] });
    await old;
    expect(state.selectedAppId).toBe("support");
    expect(state.appMethods).toEqual([{ name: "tickets.list" }]);
    expect(state.appsLoading).toBe(false);
  });
});
