import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "./navigation.ts";
import { connectRuntime, handleRuntimeEvent } from "./app-runtime.ts";
import { refreshActiveTab, setTabFromRoute, syncUrlWithTab } from "./app-settings.ts";
import { RuntimeBrowserClient } from "./runtime.ts";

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

describe("automatic console reads", () => {
  const identity = [
    "entities.list",
    "contacts.list",
    "channels.list",
    "groups.list",
    "acl.policies.list",
    "entities.merge.candidates",
  ];
  const integrations = ["adapters.connections.list", "auth.tokens.list"];
  const overview = [...integrations, "system-presence", "schedules.list", "jobs.list"];

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it.each<[string, Tab, string[]]>([
    ["/home", "home", [...overview, ...identity]],
    ["/identity", "identity", identity],
    ["/integrations", "integrations", integrations],
    ["/app/console/records", "integrations", ["records.list", "channels.list"]],
  ])("requests only the data shown on %s", async (path, tab, expected) => {
    window.history.replaceState({}, "", path);
    const request = vi.fn(async (method: string) =>
      method === "apps.list" ? { apps: [{ id: "example" }] } : {},
    );
    const host = {
      ...createHost(tab),
      basePath: path.startsWith("/app/console/") ? "/app/console" : "",
      connected: true,
      client: { request },
      ingressCredentialsEntityIdFilter: "",
      selectedAppId: "",
      recordsLimit: 50,
    };

    await refreshActiveTab(host);

    expect(request.mock.calls.map(([method]) => method).sort()).toEqual([...expected].sort());
  });

  it("logs Identity approval events without requesting ACL or app data", () => {
    const request = vi.fn(async () => ({}));
    const host = {
      ...createHost("identity"),
      connected: true,
      client: { request },
    } as unknown as Parameters<typeof handleRuntimeEvent>[0];
    const payload = { id: "request-1" };

    handleRuntimeEvent(host, { type: "event", event: "acl.approval.requested", payload });
    handleRuntimeEvent(host, { type: "event", event: "acl.approval.resolved", payload });

    expect(request).not.toHaveBeenCalled();
    expect(host.eventLogBuffer).toMatchObject([
      { event: "acl.approval.resolved", payload },
      { event: "acl.approval.requested", payload },
    ]);
  });

  it("clears pending approvals and credentials on reconnect", () => {
    vi.spyOn(RuntimeBrowserClient.prototype, "start").mockImplementation(() => {});
    const host = {
      ...createHost("identity"),
      password: "",
      connected: true,
      client: new RuntimeBrowserClient({ url: "ws://test.invalid" }),
      aclRequests: [{ id: "request-1" }],
      aclRequestsError: "stale",
      aclRequestsResolvingId: "request-1",
      ingressCredentials: [{ id: "token-1" }],
      ingressCredentialsError: "stale",
      ingressCredentialCreating: true,
      ingressCredentialBusyId: "token-1",
    } as unknown as Parameters<typeof connectRuntime>[0];

    connectRuntime(host);

    expect(host).toMatchObject({
      connected: false,
      aclRequests: [],
      aclRequestsError: null,
      aclRequestsResolvingId: null,
      ingressCredentials: [],
      ingressCredentialsError: null,
      ingressCredentialCreating: false,
      ingressCredentialBusyId: null,
    });
  });
});
