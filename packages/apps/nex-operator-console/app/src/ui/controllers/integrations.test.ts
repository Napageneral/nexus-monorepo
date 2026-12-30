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

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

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

  it("waits for one trailing pass across a burst, even when the first list fails", async () => {
    const first = deferred();
    const trailing = deferred<unknown>();
    const started = deferred();
    const request = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockImplementationOnce(() => {
        started.resolve();
        return trailing.promise;
      })
      .mockResolvedValue({ connections: [] });
    const state = makeState(request);
    const initial = loadIntegrations(state);
    const settled = vi.fn();
    const burst = Array.from({ length: 10 }, () => loadIntegrations(state).then(settled));
    expect(request).toHaveBeenCalledTimes(1);

    first.reject(new Error("temporary failure"));
    await started.promise;
    expect(settled).not.toHaveBeenCalled();
    expect(state.integrationsLoading).toBe(true);
    expect(state.integrationsError).toBeNull();

    const rows = [connection("github", "a"), connection("github", "b")];
    trailing.resolve({ connections: rows });
    await Promise.all([initial, ...burst]);
    expect(settled).toHaveBeenCalledTimes(10);
    expect(state.integrationsAdapters).toMatchObject(rows);
    expect(state.integrationsLoading).toBe(false);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.list",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
      "adapters.connections.livesync.status",
    ]);
  });

  it("stops superseded workers and leaves the replacement's selection and setup intact", async () => {
    const blocked = deferred<unknown>();
    const full = deferred();
    const rows = Array.from({ length: 20 }, (_, i) => connection("old", String(i)));
    let reads = 0;
    const oldRequest = vi.fn((method: string) => {
      if (method === "adapters.connections.list") return Promise.resolve({ connections: rows });
      if (++reads === 8) full.resolve();
      return blocked.promise;
    });
    const state = makeState(oldRequest);
    const old = loadIntegrations(state);
    const queued = loadIntegrations(state);
    await full.promise;
    expect(reads).toBe(8);

    const selected = connection("github", "b");
    const request = vi.fn()
      .mockResolvedValueOnce({ connections: [connection("github", "a"), selected] })
      .mockResolvedValue({ connections: [] });
    state.client = makeState(request).client;
    state.integrationsSelectedAdapter = selectionKey(selected);
    state.integrationsSessionId = "new-session";
    const fresh = loadIntegrations(state);
    expect(request).toHaveBeenCalledTimes(1);
    await fresh;
    const adapters = state.integrationsAdapters;
    expect(adapters).toHaveLength(2);
    blocked.resolve({ connections: [] });
    await Promise.all([old, queued]);

    expect(oldRequest).toHaveBeenCalledTimes(9);
    expect(request).toHaveBeenCalledTimes(4);
    expect(state.integrationsAdapters).toBe(adapters);
    expect(state.integrationsSelectedAdapter).toBe(selectionKey(selected));
    expect(state.integrationsSessionId).toBe("new-session");
    expect(state.integrationsError).toBeNull();
    expect(state.integrationsLoading).toBe(false);
  });

  it("ignores an old rejection and cleanup while the new client is still loading", async () => {
    const before = deferred();
    const after = deferred();
    const state = makeState(vi.fn(() => before.promise));
    const old = loadIntegrations(state);
    const request = vi.fn(() => after.promise);
    state.client = makeState(request).client;
    const fresh = loadIntegrations(state);
    expect(request).toHaveBeenCalledTimes(1);
    before.reject(new Error("old error"));
    await old;
    expect(state.integrationsError).toBeNull();
    expect(state.integrationsLoaded).toBe(false);
    expect(state.integrationsLoading).toBe(true);

    after.reject(new Error("current error"));
    await fresh;
    expect(state.integrationsError).toContain("current error");
    expect(state.integrationsLoading).toBe(false);
    expect(state.integrationsLoaded).toBe(true);
  });

  it("discards a pending list on disconnect even if the same client reconnects", async () => {
    const before = deferred<unknown>();
    const request = vi.fn().mockReturnValueOnce(before.promise).mockResolvedValue({ connections: [] });
    const state = makeState(request);
    const old = loadIntegrations(state);
    state.connected = false;
    await loadIntegrations(state);
    expect(state.integrationsError).toBe("Runtime not connected.");
    expect(state.integrationsLoading).toBe(false);
    state.connected = true;
    await loadIntegrations(state);
    before.resolve({ connections: [connection("old", "a")] });
    await old;
    expect(request).toHaveBeenCalledTimes(2);
    expect(state.integrationsAdapters).toEqual([]);
    expect(state.integrationsError).toBeNull();
  });

  it("keeps the toggle result when an earlier status read finishes late", async () => {
    const started = deferred();
    const status = deferred<unknown>();
    const selected = connection("github", disabled.connectionId);
    const enabled = { configured: true, running: true, state: "running" };
    let statusCalls = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "adapters.connections.list") return { connections: [selected] };
      if (method === "adapter.connections.list") return { connections: [] };
      if (method === "adapters.connections.livesync.status") {
        if (++statusCalls === 1) {
          started.resolve();
          return status.promise;
        }
        return { connectionId: selected.connectionId, live_sync: enabled };
      }
      return { connectionId: selected.connectionId, live_sync: enabled };
    });
    const state = makeState(request);
    state.integrationsAdapters = [selected];
    state.integrationsSelectedAdapter = selectionKey(selected);
    const old = loadIntegrations(state);
    await started.promise;
    await setIntegrationLivesync(state, "github", true);
    expect(state.integrationsAdapters[0].live_sync).toEqual(enabled);
    expect(state.integrationsLoading).toBe(false);
    status.resolve(disabled);
    await old;
    expect(state.integrationsAdapters[0].live_sync).toEqual(enabled);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
      "adapters.connections.livesync.enable",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
    ]);
  });

  it("replaces a single refresh started during a live-sync toggle so new connections are not dropped", async () => {
    const toggleWrite = deferred<unknown>();
    const staleList = deferred<unknown>();
    const existing = connection("github", "a");
    const added = connection("slack", "new");
    const enabled = { configured: true, running: true, state: "running" };
    let listCalls = 0;
    const request = vi.fn(async (method: string, params?: { connectionId?: string }) => {
      if (method === "adapters.connections.livesync.enable") return toggleWrite.promise;
      if (method === "adapters.connections.list") {
        if (++listCalls === 1) return staleList.promise;
        return { connections: [existing, added] };
      }
      if (method === "adapter.connections.list") return { connections: [] };
      if (method === "adapters.connections.livesync.status") {
        return params?.connectionId === "a"
          ? { connectionId: "a", live_sync: enabled }
          : { connectionId: "new", live_sync: disabled.live_sync };
      }
      return {};
    });
    const state = makeState(request);
    state.integrationsAdapters = [existing];
    state.integrationsSelectedAdapter = selectionKey(existing);

    const toggle = setIntegrationLivesync(state, "github", true);
    // Single event refresh arrives while the toggle write is still in flight.
    const eventRefresh = loadIntegrations(state);
    toggleWrite.resolve({ connectionId: "a", live_sync: enabled });
    await toggle;

    // Fresh replacement refresh ran and loaded both the existing and newly connected adapters.
    expect(state.integrationsAdapters.map((entry) => entry.connectionId)).toEqual(["a", "new"]);
    expect(state.integrationsAdapters[0].live_sync).toEqual(enabled);
    expect(state.integrationsLoading).toBe(false);

    // Late resolution of the cancelled pre-toggle list must not drop the new connection.
    staleList.resolve({ connections: [existing] });
    await eventRefresh;
    expect(state.integrationsAdapters.map((entry) => entry.connectionId)).toEqual(["a", "new"]);
    expect(state.integrationsAdapters[0].live_sync).toEqual(enabled);
  });

  it("clears loading flag if the active client disconnects mid-refresh", async () => {
    const pending = deferred<unknown>();
    const request = vi.fn(() => pending.promise);
    const state = makeState(request);
    const run = loadIntegrations(state);
    expect(state.integrationsLoading).toBe(true);
    state.connected = false;
    pending.resolve({ connections: [] });
    await run;
    expect(state.integrationsLoading).toBe(false);
  });

  it("keeps a queued refresh across a toggle and waits for its post-write inventory", async () => {
    const before = deferred<unknown>();
    const after = deferred<unknown>();
    const started = deferred();
    const selected = connection("github", disabled.connectionId);
    const request = vi.fn()
      .mockReturnValueOnce(before.promise)
      .mockResolvedValueOnce(disabled)
      .mockImplementationOnce(() => {
        started.resolve();
        return after.promise;
      })
      .mockResolvedValueOnce({ connections: [{ id: selected.connectionId }] })
      .mockResolvedValueOnce(disabled);
    const state = makeState(request);
    state.integrationsAdapters = [selected];
    state.integrationsSelectedAdapter = selectionKey(selected);
    const old = loadIntegrations(state);
    const queued = loadIntegrations(state).then(() => state.integrationsAdapters[0].connections);
    const toggle = setIntegrationLivesync(state, "github", false);
    await started.promise;
    before.resolve({ connections: [] });
    // Let the superseded list and its cleanup settle before releasing the fresh list.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.integrationsLoading).toBe(true);
    after.resolve({ connections: [selected] });
    expect(await queued).toMatchObject([{ id: selected.connectionId }]);
    await Promise.all([old, toggle]);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "adapters.connections.list",
      "adapters.connections.livesync.disable",
      "adapters.connections.list",
      "adapter.connections.list",
      "adapters.connections.livesync.status",
    ]);
  });

  it("does not let a replaced client's write retire a new read or clear another action", async () => {
    const before = deferred<unknown>();
    const after = deferred<unknown>();
    const list = deferred<unknown>();
    const selected = connection("github", disabled.connectionId);
    const state = makeState(vi.fn(() => before.promise));
    state.integrationsAdapters = [selected];
    state.integrationsSelectedAdapter = selectionKey(selected);
    const old = setIntegrationLivesync(state, "github", true);
    const request = vi.fn().mockReturnValueOnce(list.promise).mockReturnValueOnce(after.promise);
    state.client = makeState(request).client;
    const fresh = loadIntegrations(state);
    const toggle = setIntegrationLivesync(state, "github", false);
    before.resolve({ connectionId: selected.connectionId, live_sync: {
      configured: true, running: true, state: "running",
    } });
    await old;
    expect(state.integrationsAdapters[0].live_sync).toBeUndefined();
    expect(state.integrationsBusyAction).toBe("livesync_off");
    expect(state.integrationsLoading).toBe(true);
    list.reject(new Error("new read failed"));
    await fresh;
    expect(state.integrationsError).toContain("new read failed");
    after.resolve(disabled);
    await toggle;
    expect(state.integrationsBusyAction).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refreshes immediately after one disconnect without waiting for a stale list", async () => {
    const before = deferred<unknown>();
    const selected = connection("github", "a");
    const request = vi.fn()
      .mockReturnValueOnce(before.promise)
      .mockResolvedValueOnce({ status: "disconnected" })
      .mockResolvedValueOnce({ connections: [] });
    const state = makeState(request);
    state.integrationsAdapters = [selected];
    state.integrationsSelectedAdapter = selectionKey(selected);
    const old = loadIntegrations(state);
    await disconnectIntegrationAdapter(state, "github");
    expect(state.integrationsAdapters).toEqual([]);
    before.resolve({ connections: [selected] });
    await old;
    expect(state.integrationsSelectedAdapter).toBe("");
    expect(state.integrationsAdapters).toEqual([]);
    expect(request.mock.calls).toEqual([
      ["adapters.connections.list", { include_summaries: false }],
      ["adapters.connections.disconnect", { connectionId: "a" }],
      ["adapters.connections.list", { include_summaries: false }],
    ]);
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
