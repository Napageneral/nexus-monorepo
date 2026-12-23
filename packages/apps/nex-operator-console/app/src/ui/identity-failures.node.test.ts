import { afterEach, expect, it, vi } from "vitest";
import { storeDeviceAuthToken } from "./device-auth";
import { loadOrCreateDeviceIdentity } from "./device-identity";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reports a failed device token write without exposing the token or breaking login", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  if (typeof window === "undefined") vi.stubGlobal("window", globalThis);
  const setItem = vi.fn(() => { throw new Error("private"); });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem });
  expect(storeDeviceAuthToken({ deviceId: "d", role: "user", token: "private" }).token).toBe("private");
  expect(setItem).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("reports recovery from unreadable device identity data without logging the stored value", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => "{private", setItem, removeItem: vi.fn() });
  const identity = await loadOrCreateDeviceIdentity();
  expect(identity.deviceId).toBeTruthy();
  expect(setItem).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});
