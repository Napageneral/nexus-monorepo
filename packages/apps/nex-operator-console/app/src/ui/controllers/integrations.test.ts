import { describe, expect, it, vi } from "vitest";
import {
  backfillIntegrationAdapter,
  disconnectIntegrationAdapter,
  loadIntegrations,
  selectionKey,
  setIntegrationLivesync,
  startIntegrationCustomFlow,
  submitIntegrationCustomFlow,
  testIntegrationAdapter,
  type AdapterConnectionEntry,
  type IntegrationsState,
} from "./integrations.ts";

type ClientRequestMock = ReturnType<typeof vi.fn>;

function makeState(requestMock: ClientRequestMock): IntegrationsState {
  return {
    client: {
      request: requestMock as NonNullable<IntegrationsState["client"]>["request"],
    },
    connected: true,
    integrationsLoading: false,
    integrationsBusyAdapter: null,
    integrationsBusyAction: null,
    integrationsError: null,
    integrationsMessage: null,
    integrationsLoaded: false,
    integrationsAdapters: [],
    integrationsSelectedAdapter: "",
    integrationsSessionId: "",
    integrationsPayloadText: "{}",
    integrationsPendingFields: [],
    integrationsInstructions: null,
  };
}

function connection(adapter: string, connectionId: string): AdapterConnectionEntry {
  return {
    adapter,
    connectionId,
    name: adapter,
    status: "connected",
    authMethod: null,
    account: connectionId,
    lastSync: null,
    error: null,
  };
}

const disabled = {
  connectionId: "connection-github",
  live_sync: { configured: false, running: false, state: "disabled" },
};

describe("integrations controller", () => {
  it("loads adapters and selects the first adapter by default", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "adapters.connections.list") {
        return {
          connections: [
            {
              connectionId: "connection-github",
              adapter: "github",
              name: "GitHub",
              status: "connected",
              authMethodId: null,
              authMethod: "custom_flow",
              account: null,
              lastSync: null,
              error: null,
            },
            {
              connectionId: "connection-slack",
              adapter: "slack",
              name: "Slack",
              status: "disconnected",
              authMethodId: null,
              authMethod: "oauth2",
              account: null,
              lastSync: 123,
              error: null,
            },
          ],
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const state = makeState(request);

    await loadIntegrations(state);

    expect(request).toHaveBeenNthCalledWith(1, "adapters.connections.list", { include_summaries: false });
    expect(state.integrationsAdapters).toHaveLength(2);
    expect(state.integrationsSelectedAdapter).toBe(selectionKey(state.integrationsAdapters[0]));
    expect(state.integrationsError).toBeNull();
    expect(state.integrationsLoaded).toBe(true);
    expect(state.integrationsLoading).toBe(false);
  });

  it.each([
    [1, 1],
    [5, 1],
    [5, 5],
    [200, 1],
    [200, 10],
  ])("hydrates in order with a shared limit (connections %i, adapters %i)", async (count, adapters) => {
    const rows = Array.from({ length: count }, (_, i) =>
      connection(`adapter-${i % adapters}`, `id-${String(i).padStart(3, "0")}`),
    );
    const sorted = [...rows].sort(
      (a, b) => a.name.localeCompare(b.name) || a.connectionId.localeCompare(b.connectionId),
    );
    const inventory = new Map<string, { id: string; display_name: string }[]>();
    for (const { adapter, connectionId } of rows) {
      if (!inventory.has(adapter)) inventory.set(adapter, []);
      inventory.get(adapter)!.push({ id: connectionId, display_name: ` ${adapter} ` });
    }
    const sync = (id: string) => id.endsWith("0")
      ? { configured: true, running: true, state: "running" }
      : disabled.live_sync;
    let active = 0;
    let peak = 0;
    let started = 0;
    const finished: number[] = [];
    const request = vi.fn(async (method: string, params: { adapter: string; connectionId: string }) => {
      if (method === "adapters.connections.list") return { connections: [...rows].reverse() };
      const index = started++;
      peak = Math.max(peak, ++active);
      // Stagger completions deterministically without timers.
      await Promise.resolve();
      if (index % 2 === 0) await Promise.resolve();
      finished.push(index);
      active--;
      if (method === "adapter.connections.list") return { connections: inventory.get(params.adapter) };
      return { connectionId: params.connectionId, live_sync: sync(params.connectionId) };
    });
    const state = makeState(request);

    await loadIntegrations(state);

    expect(finished[0]).toBe(1);
    expect(request.mock.calls).toEqual([
      ["adapters.connections.list", { include_summaries: false }],
      ...Array.from(inventory.keys(), (adapter) => ["adapter.connections.list", { adapter }]),
      ...sorted.map(({ connectionId }) => ["adapters.connections.livesync.status", { connectionId }]),
    ]);
    const expected = sorted.map((row) => ({
      ...row,
      connections: [{ id: row.connectionId, displayName: row.adapter, credentialRef: null, status: null }],
      live_sync: sync(row.connectionId),
    }));
    expect(JSON.stringify(state.integrationsAdapters)).toBe(JSON.stringify(expected));
    expect(peak).toBe(Math.min(8, count + adapters));
  });

  it("keeps duplicate identities and selected setup across partial reads, clearing setup on removal", async () => {
    const selected = connection("github", "b");
    const other = connection("slack", "a");
    const blank = connection("github", "");
    let rows = [other, selected, blank];
    const request = vi.fn(async (method: string, params: { adapter: string; connectionId: string }) => {
      if (method === "adapters.connections.list") return { connections: rows };
      if (method === "adapter.connections.list") {
        if (params.adapter === "slack") throw new Error("Inventory unavailable");
        return {
          connections: [
            { connectionId: " b ", id: "ignored", display_name: " First " },
            { id: "a" },
            { id: "  " },
            { connectionId: " ", id: " b ", credential_ref: " ref ", status: " ready " },
          ],
        };
      }
      if (params.connectionId === "b") throw new Error("Status unavailable");
      return { ...disabled, connectionId: params.connectionId };
    });
    const state = makeState(request);
    const setup = {
      integrationsSelectedAdapter: selectionKey(selected),
      integrationsSessionId: "session",
      integrationsPayloadText: '{"token":"private"}',
      integrationsPendingFields: [{ name: "key", label: "Key", type: "secret" as const, required: true }],
      integrationsInstructions: "Enter key",
    };
    Object.assign(state, setup);

    await loadIntegrations(state);

    expect(state.integrationsError).toBeNull();
    expect(state).toMatchObject(setup);
    expect(request).not.toHaveBeenCalledWith("adapters.connections.livesync.status", { connectionId: "" });
    expect(state.integrationsAdapters).toStrictEqual([
      { ...blank, connections: [], live_sync: undefined },
      {
        ...selected,
        connections: [
          { id: "b", displayName: "First", credentialRef: null, status: null },
          { id: "b", displayName: null, credentialRef: "ref", status: "ready" },
        ],
        live_sync: undefined,
      },
      { ...other, connections: [], live_sync: disabled.live_sync },
    ]);

    rows = [other, blank];
    await loadIntegrations(state);

    expect(state).toMatchObject({
      integrationsSelectedAdapter: selectionKey(blank),
      integrationsSessionId: "",
      integrationsPayloadText: "{}",
      integrationsPendingFields: [],
      integrationsInstructions: null,
    });
  });

  it("runs custom setup start+submit and refreshes adapters", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        status: "requires_input",
        sessionId: "setup-123",
        instructions: "Provide fields",
        fields: [{ name: "app_id", label: "App ID", type: "text", required: true }],
      })
      .mockResolvedValueOnce({
        connections: [
          {
            connectionId: "connection-github",
            adapter: "github",
            name: "GitHub",
            status: "connected",
            authMethod: "custom_flow",
            authMethodId: null,
            account: "installation-42",
            lastSync: 1,
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        connections: [{ id: "installation-42", status: "ready" }],
      })
      .mockResolvedValueOnce(disabled)
      .mockResolvedValueOnce({
        status: "completed",
        sessionId: "setup-123",
        message: "Connected",
      })
      .mockResolvedValueOnce({
        connections: [
          {
            connectionId: "connection-github",
            adapter: "github",
            name: "GitHub",
            status: "connected",
            authMethod: "custom_flow",
            authMethodId: null,
            account: "installation-42",
            lastSync: 999,
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        connections: [{ id: "installation-42", status: "active" }],
      })

    const state = makeState(request);
    state.integrationsAdapters = [
      {
        connectionId: "connection-github",
        adapter: "github",
        name: "GitHub",
        status: "disconnected",
        authMethod: "custom_flow",
        account: null,
        lastSync: null,
        error: null,
      },
    ];
    state.integrationsSelectedAdapter = selectionKey(state.integrationsAdapters[0]);
    state.integrationsPayloadText = JSON.stringify({
      app_id: "9001",
      installation_id: "42",
      private_key_pem: "pem",
    });

    await startIntegrationCustomFlow(state, { adapter: "github", authMethodId: "installation" });
    expect(state.integrationsSessionId).toBe("setup-123");
    expect(state.integrationsPendingFields).toHaveLength(1);
    expect(state.integrationsInstructions).toBe("Provide fields");

    await submitIntegrationCustomFlow(state, "github");
    expect(state.integrationsSessionId).toBe("");
    expect(state.integrationsPendingFields).toEqual([]);
    expect(state.integrationsInstructions).toBeNull();

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.custom.start",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
      "adapters.connections.custom.submit",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
    ]);
  });

  it("surfaces payload parse errors and skips the setup request", async () => {
    const request = vi.fn();
    const state = makeState(request);
    state.integrationsAdapters = [
      {
        connectionId: "connection-github",
        adapter: "github",
        name: "GitHub",
        status: "disconnected",
        authMethod: "custom_flow",
        account: null,
        lastSync: null,
        error: null,
      },
    ];
    state.integrationsSelectedAdapter = selectionKey(state.integrationsAdapters[0]);
    state.integrationsPayloadText = "[]";

    await startIntegrationCustomFlow(state, { adapter: "github", authMethodId: "installation" });

    expect(request).not.toHaveBeenCalled();
    expect(state.integrationsError).toContain("Payload must be a JSON object.");
  });

  it("tests and disconnects an adapter with refresh", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, latency: 19 })
      .mockResolvedValueOnce({
        connections: [
          {
            connectionId: "connection-github",
            adapter: "github",
            name: "GitHub",
            status: "connected",
            authMethod: "custom_flow",
            authMethodId: null,
            account: "installation-42",
            lastSync: 1,
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        connections: [{ id: "installation-42", status: "active" }],
      })
      .mockResolvedValueOnce(disabled)
      .mockResolvedValueOnce({
        status: "disconnected",
        account: "installation-42",
        service: "github",
      })
      .mockResolvedValueOnce({
        connections: [
          {
            connectionId: "connection-github",
            adapter: "github",
            name: "GitHub",
            status: "disconnected",
            authMethod: "custom_flow",
            authMethodId: null,
            account: null,
            lastSync: 2,
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        connections: [],
      });

    const state = makeState(request);
    state.integrationsAdapters = [
      {
        connectionId: "connection-github",
        adapter: "github",
        name: "GitHub",
        status: "connected",
        authMethod: "custom_flow",
        account: "installation-42",
        lastSync: null,
        error: null,
        metadata: { monitor: { running: true } },
      },
    ];
    state.integrationsSelectedAdapter = selectionKey(state.integrationsAdapters[0]);
    state.integrationsSessionId = "setup-123";
    state.integrationsPendingFields = [
      { name: "app_id", label: "App ID", type: "text", required: true },
    ];
    state.integrationsInstructions = "fill in";

    await testIntegrationAdapter(state, "github");
    expect(state.integrationsMessage).toContain("connection test passed");

    await disconnectIntegrationAdapter(state, "github");
    expect(state.integrationsSessionId).toBe("");
    expect(state.integrationsPendingFields).toEqual([]);
    expect(state.integrationsInstructions).toBeNull();
    expect(state.integrationsMessage).toContain("github: disconnected");

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.test",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
      "adapters.connections.disconnect",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
    ]);
  });

  it("backs fills and toggles livesync on a concrete connection", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        status: "queued",
        connectionId: "connection-github",
        since: "2001-01-01T00:00:00Z",
      })
      .mockResolvedValueOnce({
        connections: [
          {
            connectionId: "connection-github",
            adapter: "github",
            name: "GitHub",
            status: "connected",
            authMethod: "custom_flow",
            authMethodId: null,
            account: "installation-42",
            lastSync: 3,
            error: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        connections: [{ id: "installation-42", status: "active" }],
      })
      .mockResolvedValueOnce(disabled)
      .mockResolvedValueOnce(disabled)
      .mockResolvedValueOnce({
        connectionId: "connection-github",
        live_sync: { configured: true, running: false, state: "configured_not_running" },
      });

    const state = makeState(request);
    state.integrationsAdapters = [
      {
        connectionId: "connection-github",
        adapter: "github",
        name: "GitHub",
        status: "connected",
        authMethod: "custom_flow",
        account: "installation-42",
        lastSync: null,
        error: null,
        metadata: { monitor: { running: true } },
      },
    ];
    state.integrationsSelectedAdapter = selectionKey(state.integrationsAdapters[0]);

    await backfillIntegrationAdapter(state, "github");
    expect(state.integrationsMessage).toContain("backfill queued");

    await setIntegrationLivesync(state, "github", false);
    expect(state.integrationsMessage).toContain("Disabled · not running");

    await setIntegrationLivesync(state, "github", true);
    expect(state.integrationsMessage).toContain("Configured · not running");

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.backfill",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
      "adapters.connections.livesync.disable",
      "adapters.connections.livesync.enable",
    ]);
  });
});
