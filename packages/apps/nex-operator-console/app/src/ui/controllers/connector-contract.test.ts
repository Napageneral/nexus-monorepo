import { render } from "lit";
import { describe, expect, it, vi } from "vitest";
import * as apps from "./apps";
import {
  backfillIntegrationAdapter,
  cancelIntegrationCustomFlow,
  checkIntegrationCustomFlow,
  disconnectIntegrationAdapter,
  loadIntegrations,
  selectionKey,
  setIntegrationLivesync,
  setIntegrationsSelectedAdapter,
  startIntegrationCustomFlow,
  startIntegrationOAuth,
  submitIntegrationCustomFlow,
  testIntegrationAdapter,
  type IntegrationsState,
} from "./integrations";
import { renderIntegrations } from "../views/integrations";

const adapter = "github";
const methods = [
  { id: "personal", type: "oauth2", label: "Personal" },
  { id: "enterprise", type: "oauth2", label: "Enterprise" },
  { id: "org", type: "custom_flow", label: "Organization" },
  { id: "app", type: "custom_flow", label: "App" },
];
const a = {
  adapter, name: "GitHub", auth: { methods }, connectionId: "gh-a", account: "alice",
  authMethod: "custom_flow", authMethodId: "app", error: "Expired", lastSync: 900, status: "error",
};
const b = {
  ...a, connectionId: "gh-b", account: "bob", authMethod: "oauth2", authMethodId: "personal",
  error: null, lastSync: 100, status: "connected", metadata: { monitor: { running: true } },
};
const disabled = { configured: false, running: false, state: "disabled" };
const waiting = { configured: true, running: false, state: "configured_not_running" };

async function fixture(connections = [a, b], unavailable = "") {
  const request = vi.fn(async (method: string, params: { connectionId?: string }) => {
    const { connectionId } = params;
    switch (method) {
      case "adapters.connections.list": return { connections };
      case "adapter.connections.list": return { connections: connections.map((row) => ({ id: row.connectionId })) };
      case "adapters.connections.livesync.status":
        if (connectionId === unavailable) throw new Error("Status unavailable");
        return { connectionId, live_sync: connectionId === a.connectionId ? waiting : disabled };
      case "adapters.connections.livesync.enable": return { connectionId, live_sync: disabled };
      case "adapters.connections.custom.start": return { sessionId: "session-7", status: "pending" };
      case "adapters.connections.custom.cancel": return { status: "cancelled" };
      case "adapters.connections.custom.status":
      case "adapters.connections.custom.submit": return { status: "pending" };
      case "adapters.connections.oauth.start": throw new Error("Stop before navigation");
      case "adapters.connections.test": return { ok: true, latency: 4 };
      case "adapters.connections.disconnect": return { status: "disconnected" };
      case "adapters.connections.backfill": return { status: "queued", since: "2026-01-01" };
      default: throw new Error(method);
    }
  });
  const state: IntegrationsState = {
    client: { request: request as NonNullable<IntegrationsState["client"]>["request"] },
    connected: true, integrationsLoading: false, integrationsBusyAdapter: null,
    integrationsBusyAction: null, integrationsError: null, integrationsMessage: null,
    integrationsLoaded: false, integrationsAdapters: [], integrationsSelectedAdapter: "",
    integrationsSessionId: "", integrationsPayloadText: "{}", integrationsPendingFields: [],
    integrationsInstructions: null,
  };
  await loadIntegrations(state);
  const root = document.createElement("div");
  const draw = () => render(renderIntegrations({
    connected: true, loading: false, busyAdapter: null, busyAction: null, error: null,
    message: null, adapters: state.integrationsAdapters, selectedAdapter: state.integrationsSelectedAdapter,
    sessionId: state.integrationsSessionId, payloadText: "{}", pendingFields: [], instructions: null,
    onSelectAdapter: (key) => setIntegrationsSelectedAdapter(state, key),
    onOAuthStart: (setup) => void startIntegrationOAuth(state, setup),
    onCustomStart: (setup) => void startIntegrationCustomFlow(state, setup),
    onRefresh: vi.fn(), onPayloadChange: vi.fn(), onCustomSubmit: vi.fn(), onCustomStatus: vi.fn(),
    onCustomCancel: vi.fn(), onTest: vi.fn(), onBackfill: vi.fn(), onLivesyncToggle: vi.fn(), onDisconnect: vi.fn(),
  }), root);
  draw();
  return { state, request, root, draw };
}

describe("connector request contracts", () => {
  for (const order of [[a, b], [b, a]]) {
    it(`keeps both accounts and their actions distinct with ${order[0].account} first`, async () => {
      const { state, root, draw, request } = await fixture(order);
      expect(request.mock.calls.filter(([method]) => method === "adapter.connections.list"))
        .toEqual([["adapter.connections.list", { adapter }]]);
      expect(root.querySelectorAll(".connect-adapter-card")).toHaveLength(2);
      for (const row of [b, a]) {
        const { connectionId } = row;
        const card = [...root.querySelectorAll<HTMLButtonElement>(".connect-adapter-card")]
          .find((button) => button.textContent?.includes(row.account))!;
        card.click();
        draw();
        const selected = state.integrationsAdapters.find((entry) =>
          selectionKey(entry) === state.integrationsSelectedAdapter);
        expect(selected).toMatchObject(row);
        expect(selected?.connections).toMatchObject([{ id: connectionId }]);
        expect(root.querySelector("input")?.value).toBe(connectionId);
        expect(root.querySelectorAll("input")[1].value).toBe(
          row === b ? "Disabled · not running" : "Configured · not running",
        );
        await testIntegrationAdapter(state, adapter);
        await backfillIntegrationAdapter(state, adapter);
        await disconnectIntegrationAdapter(state, adapter);
        for (const action of ["test", "backfill", "disconnect"]) {
          expect(request).toHaveBeenCalledWith(`adapters.connections.${action}`, expect.objectContaining({ connectionId }));
        }
      }
    });
  }

  it("uses the clicked manifest method and scopes submit, status and cancel to the session", async () => {
    const { state, root, request } = await fixture();
    const click = (label: string) =>
      [...root.querySelectorAll("button")].find((button) => button.textContent?.includes(label))!.click();
    click("Enterprise");
    expect(request).toHaveBeenCalledWith("adapters.connections.oauth.start", {
      adapter, authMethodId: "enterprise", redirectBaseUrl: window.location.origin,
    });
    await vi.waitFor(() => expect(state.integrationsBusyAdapter).toBeNull());
    click("Start setup · Organization");
    await vi.waitFor(() => expect(state.integrationsBusyAdapter).toBeNull());
    expect(request).toHaveBeenCalledWith("adapters.connections.custom.start", {
      adapter, authMethodId: "org", payload: {},
    });
    await submitIntegrationCustomFlow(state, adapter);
    await checkIntegrationCustomFlow(state, adapter);
    await cancelIntegrationCustomFlow(state, adapter);
    const session = { adapter, sessionId: "session-7" };
    expect(request).toHaveBeenCalledWith("adapters.connections.custom.submit", { ...session, payload: {} });
    expect(request).toHaveBeenCalledWith("adapters.connections.custom.status", session);
    expect(request).toHaveBeenCalledWith("adapters.connections.custom.cancel", session);
    expect(state.integrationsSessionId).toBe("");
  });

  it("uses the returned live sync state even when enable leaves it disabled", async () => {
    const { state, request } = await fixture();
    setIntegrationsSelectedAdapter(state, selectionKey(state.integrationsAdapters[1]));
    await setIntegrationLivesync(state, adapter, true);
    expect(request).toHaveBeenCalledWith("adapters.connections.livesync.enable", { connectionId: "gh-b" });
    expect(state.integrationsMessage).toContain("Disabled · not running");
    expect(state.integrationsAdapters.map((row) => row.live_sync)).toEqual([waiting, disabled]);
  });

  it("keeps failed status reads unknown without hiding another account", async () => {
    const { state, root, draw } = await fixture([a, b], b.connectionId);
    expect(state.integrationsError).toBeNull();
    expect(state.integrationsAdapters[0].live_sync).toEqual(waiting);
    setIntegrationsSelectedAdapter(state, selectionKey(state.integrationsAdapters[1]));
    draw();
    expect(root.querySelectorAll("input")[1].value).toBe("Unknown");
    const toggle = [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Enable live sync"));
    expect(toggle?.disabled).toBe(true);
  });

  it("keeps setup available without probing an empty connection ID", async () => {
    const { request, root } = await fixture([{ ...a, connectionId: "", status: "disconnected" }]);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.list", "adapter.connections.list",
    ]);
    const buttons = [...root.querySelectorAll("button")];
    expect(buttons.find((button) => button.textContent?.includes("Start setup"))?.disabled).toBe(false);
    expect(buttons.find((button) => button.textContent?.includes("Disconnect"))?.disabled).toBe(true);
  });

  it("clears setup secrets when changing accounts", async () => {
    const { state } = await fixture();
    state.integrationsSessionId = "private";
    state.integrationsPayloadText = '{"token":"private"}';
    setIntegrationsSelectedAdapter(state, selectionKey(state.integrationsAdapters[1]));
    expect(state.integrationsSessionId).toBe("");
    expect(state.integrationsPayloadText).toBe("{}");
  });

  it("exposes only read operations for installed apps", () => {
    expect(Object.keys(apps).sort()).toEqual(["loadInstalledAppMethods", "loadInstalledApps"]);
  });
});
