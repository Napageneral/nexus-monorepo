import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "./navigation.ts";
import { setTabFromRoute, syncUrlWithTab } from "./app-settings.ts";

type SettingsHost = Parameters<typeof setTabFromRoute>[0] & {
  logsPollInterval: number | null;
  debugPollInterval: number | null;
  systemSubTab: "overview" | "config" | "logs" | "debug";
};

const createHost = (tab: Tab): SettingsHost => ({
  settings: {
    runtimeUrl: "",
    token: "",
    lastActiveSessionKey: "main",
    theme: "system",
    navCollapsed: false,
    navGroupsCollapsed: {},
  },
  theme: "system",
  themeResolved: "dark",
  applySessionKey: "main",
  tab,
  connected: false,
  logsAtBottom: false,
  eventLog: [],
  eventLogBuffer: [],
  basePath: "",
  themeMedia: null,
  themeMediaHandler: null,
  directorySearchQuery: "",
  directorySelectedEntityId: null,
  logsPollInterval: null,
  debugPollInterval: null,
  systemSubTab: "overview",
});

describe("setTabFromRoute", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts and stops log polling based on the tab", () => {
    const host = createHost("identity");
    host.systemSubTab = "logs";

    setTabFromRoute(host, "system");
    expect(host.logsPollInterval).not.toBeNull();
    expect(host.debugPollInterval).toBeNull();

    setTabFromRoute(host, "identity");
    expect(host.logsPollInterval).toBeNull();
  });

  it("starts and stops debug polling based on the tab", () => {
    const host = createHost("identity");
    host.systemSubTab = "debug";

    setTabFromRoute(host, "system");
    expect(host.debugPollInterval).not.toBeNull();
    expect(host.logsPollInterval).toBeNull();

    setTabFromRoute(host, "identity");
    expect(host.debugPollInterval).toBeNull();
  });

  it("preserves nested identity detail routes during hydration sync", () => {
    const host = createHost("identity");
    host.basePath = "/app/console";
    window.history.replaceState({}, "", "/app/console/identity/entity/entity-casey");

    syncUrlWithTab(host, "identity", true, { preserveNestedPath: true });

    expect(window.location.pathname).toBe("/app/console/identity/entity/entity-casey");
  });

  it("does not preserve arbitrary nested paths outside known identity detail routes", () => {
    const host = createHost("integrations");
    host.basePath = "/app/console";
    window.history.replaceState({}, "", "/app/console/integrations/custom/legacy");

    syncUrlWithTab(host, "integrations", true, { preserveNestedPath: true });

    expect(window.location.pathname).toBe("/app/console/integrations");
  });
});
