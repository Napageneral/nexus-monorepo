import { describe, expect, it, vi } from "vitest";
import { loadInstalledApps, type AppsState } from "./apps.ts";

type ClientRequestMock = ReturnType<typeof vi.fn>;

function makeState(requestMock: ClientRequestMock): AppsState {
  return {
    client: {
      request: requestMock as NonNullable<AppsState["client"]>["request"],
    },
    connected: true,
    appsLoading: false,
    appsError: null,
    installedApps: [],
    selectedAppId: "",
    appMethodsLoading: false,
    appMethodsError: null,
    appMethods: [],
  };
}

describe("read-only app inventory", () => {
  it("preserves a selected installed app across refresh", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ apps: [{ id: "one" }, { id: "two" }] })
      .mockResolvedValueOnce({ methods: [] });
    const state = makeState(request);
    state.selectedAppId = "two";
    await loadInstalledApps(state);
    expect(request.mock.calls).toEqual([["apps.list", {}], ["apps.methods", { id: "two" }]]);
  });

  it("reports inventory errors without attempting a write", async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error("inventory unavailable"));
    const state = makeState(request);
    await loadInstalledApps(state);
    expect(state.appsError).toBe("inventory unavailable");
    expect(state.appsLoading).toBe(false);
    expect(request.mock.calls).toEqual([["apps.list", {}]]);
  });

  it("skips inventory requests when disconnected", async () => {
    const request = vi.fn();
    const state = makeState(request);
    state.connected = false;
    await loadInstalledApps(state);
    expect(request).not.toHaveBeenCalled();
  });
});
