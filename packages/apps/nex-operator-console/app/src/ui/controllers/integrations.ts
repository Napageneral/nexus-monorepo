export type AdapterConnectionStatus = "connected" | "disconnected" | "error" | "expired";
export type AdapterConnectionAuthMethod =
  | "oauth2"
  | "api_key"
  | "file_upload"
  | "custom_flow"
  | null;

export type AdapterAuthFieldOption = {
  label: string;
  value: string;
};

export type AdapterAuthField = {
  name: string;
  label: string;
  type: "secret" | "text" | "select";
  required: boolean;
  placeholder?: string;
  options?: AdapterAuthFieldOption[];
};

export type AdapterAuthMethod = { id: string } & (
  | {
      type: "oauth2";
      label: string;
      icon: string;
      service: string;
      scopes: string[];
    }
  | {
      type: "api_key";
      label: string;
      icon: string;
      service: string;
      fields: AdapterAuthField[];
    }
  | {
      type: "file_upload";
      label: string;
      icon: string;
      accept: string[];
      templateUrl?: string;
      maxSize?: number;
    }
  | {
      type: "custom_flow";
      label: string;
      icon: string;
      service: string;
      fields?: AdapterAuthField[];
    });

export type AdapterAuthManifest = {
  methods: AdapterAuthMethod[];
  setupGuide?: string;
};

export type AdapterConnectionIdentity = {
  id: string;
  displayName: string | null;
  credentialRef: string | null;
  status: string | null;
};

export type AdapterConnectionEntry = {
  connectionId: string;
  adapter: string;
  name: string;
  status: AdapterConnectionStatus;
  authMethod: AdapterConnectionAuthMethod;
  authMethodId?: string | null;
  live_sync?: LiveSync;
  auth?: AdapterAuthManifest;
  account: string | null;
  lastSync: number | null;
  error: string | null;
  connections?: AdapterConnectionIdentity[];
  metadata?: Record<string, unknown>;
};

type AdapterConnectionsListResult = {
  connections?: AdapterConnectionEntry[];
};

type AdapterConnectionsResult = {
  connections?: Array<{
    id?: unknown;
    connectionId?: unknown;
    display_name?: unknown;
    credential_ref?: unknown;
    status?: unknown;
  }>;
};

type AdapterConnectionsOAuthStartResult = {
  redirectUrl: string;
  state: string;
  expiresAt: number;
};

export type AdapterConnectionsCustomResult = {
  status: "pending" | "requires_input" | "completed" | "failed" | "cancelled";
  sessionId?: string;
  account?: string;
  service?: string;
  message?: string;
  instructions?: string;
  fields?: AdapterAuthField[];
  secretFieldsPresent?: boolean;
  metadata?: Record<string, unknown>;
};

type AdapterConnectionsTestResult = {
  ok: boolean;
  latency: number;
  account?: string;
  error?: string | null;
};

type AdapterConnectionsDisconnectResult = {
  status: string;
  account?: string;
  service?: string;
};

type AdapterConnectionsBackfillResult = {
  status: "queued" | "running";
  connectionId: string;
  account?: string;
  service?: string;
  since: string;
  job_definition_id?: string;
  job_run_id?: string;
  queue_entry_id?: string;
  existing_run?: boolean;
};

type LiveSync = {
  configured: boolean;
  running: boolean;
  state: "disabled" | "configured_not_running" | "running";
};

type AdapterConnectionsLivesyncResult = {
  connectionId: string;
  live_sync: LiveSync;
};

export type SetupMethod = { adapter: string; authMethodId: string };

export type IntegrationsState = {
  client: {
    request<T = unknown>(method: string, params?: unknown): Promise<T>;
  } | null;
  connected: boolean;
  integrationsLoading: boolean;
  integrationsBusyAdapter: string | null;
  integrationsBusyAction: string | null;
  integrationsError: string | null;
  integrationsMessage: string | null;
  integrationsLoaded: boolean;
  integrationsAdapters: AdapterConnectionEntry[];
  integrationsSelectedAdapter: string;
  integrationsSessionId: string;
  integrationsPayloadText: string;
  integrationsPendingFields: AdapterAuthField[];
  integrationsInstructions: string | null;
};

function trimOrEmpty(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function parsePayload(payloadText: string): Record<string, unknown> | undefined {
  const trimmed = payloadText.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Payload must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

type AdapterInventory = Map<string, AdapterConnectionIdentity[]>;

function indexAdapterConnections(payload: AdapterConnectionsResult | undefined): AdapterInventory {
  const inventory: AdapterInventory = new Map();
  if (!Array.isArray(payload?.connections)) {
    return inventory;
  }
  for (const entry of payload.connections) {
    const id =
      (typeof entry?.connectionId === "string" && entry.connectionId.trim()) ||
      (typeof entry?.id === "string" && entry.id.trim());
    if (!id) continue;
    // Only exact IDs match, so insertion order preserves the old stable sort's ties.
    const matches = inventory.get(id) ?? [];
    matches.push({
      id,
      displayName: typeof entry.display_name === "string" ? entry.display_name.trim() || null : null,
      credentialRef: typeof entry.credential_ref === "string" ? entry.credential_ref.trim() || null : null,
      status: typeof entry.status === "string" ? entry.status.trim() || null : null,
    });
    inventory.set(id, matches);
  }
  return inventory;
}

const HYDRATION_CONCURRENCY = 8;

async function runHydrationReads(
  reads: Array<() => Promise<void>>,
  current: () => boolean,
): Promise<void> {
  const pending = reads.values();
  async function worker() {
    for (const read of pending) {
      if (!current()) return;
      try {
        await read();
      } catch {
        // Leave this inventory empty or status unknown and continue the other reads.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(HYDRATION_CONCURRENCY, reads.length) }, worker));
}

export function selectionKey(entry: AdapterConnectionEntry): string {
  return JSON.stringify([entry.adapter, entry.connectionId]);
}

function selectedAdapterEntry(state: IntegrationsState): AdapterConnectionEntry | undefined {
  return state.integrationsAdapters.find((entry) => selectionKey(entry) === state.integrationsSelectedAdapter);
}

function selectedConnectionId(state: IntegrationsState, adapter: string): string {
  const entry = selectedAdapterEntry(state);
  return entry?.adapter === adapter ? trimOrEmpty(entry.connectionId) : "";
}

function clearSetup(state: IntegrationsState): void {
  state.integrationsSessionId = "";
  state.integrationsPendingFields = [];
  state.integrationsInstructions = null;
  state.integrationsPayloadText = "{}";
}

const busyActions = new WeakMap<IntegrationsState, object>();

function setBusy(state: IntegrationsState, adapter: string, action: string) {
  const client = state.client;
  const owner = {
    connected: () => state.client === client && state.connected,
    clear() {
      if (busyActions.get(state) !== owner) return;
      busyActions.delete(state);
      state.integrationsBusyAdapter = null;
      state.integrationsBusyAction = null;
    },
  };
  busyActions.set(state, owner);
  state.integrationsBusyAdapter = adapter;
  state.integrationsBusyAction = action;
  state.integrationsError = null;
  state.integrationsMessage = null;
  return owner;
}

const DEFAULT_BACKFILL_SINCE = "2001-01-01T00:00:00Z";
const LIVESYNC_ENABLE_METHOD = "adapters.connections.livesync.enable";
const LIVESYNC_DISABLE_METHOD = "adapters.connections.livesync.disable";

function applyCustomFlowResult(
  state: IntegrationsState,
  adapter: string,
  result: AdapterConnectionsCustomResult,
): void {
  const messageParts: string[] = [];
  messageParts.push(`${adapter}: ${result.status}`);
  if (result.message) {
    messageParts.push(result.message);
  }
  if (result.instructions) {
    messageParts.push(result.instructions);
  }
  state.integrationsMessage = messageParts.join(" - ");
  state.integrationsSessionId = trimOrEmpty(result.sessionId) || state.integrationsSessionId;
  state.integrationsPendingFields = Array.isArray(result.fields) ? result.fields : [];
  state.integrationsInstructions = trimOrEmpty(result.instructions) || null;

  if (result.status === "completed" || result.status === "cancelled") {
    clearSetup(state);
  }
}

function consumeCallbackSignal(state: IntegrationsState): void {
  if (typeof window === "undefined") {
    return;
  }
  const url = new URL(window.location.href);
  const connected = trimOrEmpty(url.searchParams.get("connected"));
  const error = trimOrEmpty(url.searchParams.get("error"));
  if (!connected && !error) {
    return;
  }
  if (connected) {
    state.integrationsMessage = `OAuth connected for adapter: ${connected}`;
  } else if (error) {
    state.integrationsError = `OAuth callback error: ${error}`;
  }
  url.searchParams.delete("connected");
  url.searchParams.delete("error");
  window.history.replaceState({}, "", url.toString());
}

function resolveBackfillSince(entry: AdapterConnectionEntry | undefined): string {
  const metadata = entry?.metadata as Record<string, any> | undefined;
  const sync = metadata?.sync as Record<string, any> | undefined;
  const config = metadata?.config as Record<string, any> | undefined;
  const backfillSince =
    typeof metadata?.backfill_since === "string" && metadata.backfill_since.trim()
      ? metadata.backfill_since.trim()
      : typeof sync?.backfill_since === "string" && sync.backfill_since.trim()
        ? sync.backfill_since.trim()
        : typeof config?.backfill_since === "string" && config.backfill_since.trim()
          ? config.backfill_since.trim()
          : "";
  return backfillSince || DEFAULT_BACKFILL_SINCE;
}

function readLiveSync(result: AdapterConnectionsLivesyncResult, connectionId: string) {
  const sync = result?.live_sync;
  if (result?.connectionId === connectionId && typeof sync?.configured === "boolean" &&
      typeof sync.running === "boolean" &&
      ["disabled", "configured_not_running", "running"].includes(sync.state)) {
    return sync;
  }
}

export function liveSyncLabel(sync?: LiveSync): string {
  if (!sync) return "Unknown";
  const configuration = sync.configured ? "Configured" : "Disabled";
  return `${configuration} · ${sync.running ? "running" : "not running"}`;
}

export function setIntegrationsSelectedAdapter(state: IntegrationsState, adapter: string): void {
  if (state.integrationsBusyAdapter || state.integrationsSelectedAdapter === adapter) return;
  clearSetup(state);
  state.integrationsSelectedAdapter = adapter;
  state.integrationsError = null;
  state.integrationsMessage = null;
}

export function setIntegrationsPayloadText(state: IntegrationsState, payloadText: string): void {
  state.integrationsPayloadText = payloadText;
}

type IntegrationClient = NonNullable<IntegrationsState["client"]>;
type Refresh = { client: IntegrationClient; trailing: boolean; promise: Promise<void> };
const refreshes = new WeakMap<IntegrationsState, Refresh>();

export function loadIntegrations(state: IntegrationsState): Promise<void> {
  const client = state.client;
  if (!client || !state.connected) {
    refreshes.delete(state);
    state.integrationsLoading = false;
    state.integrationsLoaded = true;
    state.integrationsError = "Runtime not connected.";
    return Promise.resolve();
  }
  const active = refreshes.get(state);
  if (active?.client === client) {
    active.trailing = true;
    return active.promise;
  }

  state.integrationsLoading = true;
  state.integrationsError = null;
  consumeCallbackSignal(state);
  const current = () => refreshes.get(state) === refresh && state.client === client && state.connected;
  const refresh: Refresh = {
    client,
    trailing: false,
    promise: readIntegrations(client, current)
      .then((next) => {
        if (!current() || !next) return;
        state.integrationsAdapters = next;
        if (!selectedAdapterEntry(state)) {
          if (state.integrationsSelectedAdapter) clearSetup(state);
          state.integrationsSelectedAdapter = next.length ? selectionKey(next[0]) : "";
        }
      })
      .catch((error) => {
        if (current()) state.integrationsError = String(error);
      })
      .finally(() => {
        const latest = refreshes.get(state);
        if (latest !== refresh) {
          // A mutation can start a replacement pass before this one finishes.
          if (latest?.client === client) return latest.promise;
          return;
        }
        refreshes.delete(state);
        if (state.client !== client || !state.connected) {
          if (state.client === client) state.integrationsLoading = false;
          return;
        }
        // Chain the follow-up so every overlapping caller waits for fresh data.
        if (refresh.trailing) return loadIntegrations(state);
        state.integrationsLoaded = true;
        state.integrationsLoading = false;
      }),
  };
  refreshes.set(state, refresh);
  return refresh.promise;
}

async function readIntegrations(client: IntegrationClient, current: () => boolean) {
  const result = await client.request<AdapterConnectionsListResult>(
    "adapters.connections.list",
    // Counting each connection's records can outlast the runtime's query limit, and no page shows the counts.
    { include_summaries: false },
  );
  if (!current()) return;
  const entries = (Array.isArray(result.connections) ? result.connections : [])
    .filter((entry) => trimOrEmpty(entry.adapter))
    .sort((a, b) => a.name.localeCompare(b.name) || a.connectionId.localeCompare(b.connectionId));
  const inventories = new Map<string, AdapterInventory>();
  const statuses: (LiveSync | undefined)[] = [];
  const reads: Array<() => Promise<void>> = [];
  for (const adapter of new Set(entries.map((entry) => entry.adapter))) {
    reads.push(async () => {
      const payload = await client.request<AdapterConnectionsResult>(
        "adapter.connections.list", { adapter },
      );
      inventories.set(adapter, indexAdapterConnections(payload));
    });
  }
  entries.forEach(({ connectionId }, index) => {
    if (!connectionId) return;
    reads.push(async () => {
      const status = await client.request<AdapterConnectionsLivesyncResult>(
        "adapters.connections.livesync.status", { connectionId },
      );
      statuses[index] = readLiveSync(status, connectionId);
    });
  });
  await runHydrationReads(reads, current);
  if (!current()) return;
  return entries.map((entry, index) => ({
    ...entry,
    connections: inventories.get(entry.adapter)?.get(entry.connectionId) ?? [],
    live_sync: statuses[index],
  }));
}

// Writes retire any pre-write snapshot. A live-sync response already supplies
// the new status, but any cancelled refresh still needs a replacement read.
function refreshAfterMutation(state: IntegrationsState, patched = false) {
  const active = refreshes.get(state);
  refreshes.delete(state);
  if (patched && !active) {
    state.integrationsLoading = false;
    return;
  }
  return loadIntegrations(state);
}

export async function startIntegrationOAuth(
  state: IntegrationsState,
  setup: SetupMethod,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = setup.adapter;
  if (!target || !trimOrEmpty(setup.authMethodId)) {
    state.integrationsError = "Select an OAuth method first.";
    return;
  }
  const busy = setBusy(state, target, "oauth_start");
  try {
    const redirectBaseUrl = `${window.location.origin}`;
    const result = await state.client.request<AdapterConnectionsOAuthStartResult>(
      "adapters.connections.oauth.start",
      {
        adapter: target,
        authMethodId: setup.authMethodId,
        redirectBaseUrl,
      },
    );
    if (!busy.connected()) {
      busy.clear();
      return;
    }
    if (!trimOrEmpty(result.redirectUrl)) {
      throw new Error("Missing OAuth redirect URL.");
    }
    window.location.href = result.redirectUrl;
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
    busy.clear();
  }
}

async function runCustomFlow(
  state: IntegrationsState,
  adapter: string,
  action: "start" | "submit" | "status" | "cancel",
  authMethodId?: string,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = trimOrEmpty(adapter);
  const sessionId = action === "start" ? "" : trimOrEmpty(state.integrationsSessionId);
  if (!target) {
    state.integrationsError = "Select an adapter first.";
    return;
  }
  if (action !== "start" && !sessionId) {
    state.integrationsError = action === "submit"
      ? "Start setup first to obtain a session ID."
      : "No active setup session.";
    return;
  }
  const busy = setBusy(state, target, `custom_${action}`);
  try {
    const payload = action === "start" || action === "submit"
      ? parsePayload(state.integrationsPayloadText)
      : undefined;
    if (action === "start" && !authMethodId) {
      throw new Error("Select a setup method first.");
    }
    const result = await state.client.request<AdapterConnectionsCustomResult>(
      `adapters.connections.custom.${action}`,
      {
        adapter: target,
        ...(authMethodId ? { authMethodId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(payload ? { payload } : {}),
      },
    );
    if (!busy.connected()) return;
    applyCustomFlowResult(state, target, result);
    await refreshAfterMutation(state);
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
  } finally {
    busy.clear();
  }
}

export function startIntegrationCustomFlow(
  state: IntegrationsState,
  setup: SetupMethod,
): Promise<void> {
  return runCustomFlow(state, setup.adapter, "start", setup.authMethodId);
}

export function submitIntegrationCustomFlow(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  return runCustomFlow(state, adapter, "submit");
}

export function checkIntegrationCustomFlow(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  return runCustomFlow(state, adapter, "status");
}

export function cancelIntegrationCustomFlow(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  return runCustomFlow(state, adapter, "cancel");
}

export async function testIntegrationAdapter(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = trimOrEmpty(adapter);
  const connectionId = selectedConnectionId(state, target);
  if (!target) {
    state.integrationsError = "Select an adapter first.";
    return;
  }
  if (!connectionId) {
    state.integrationsError = "Select a connection first.";
    return;
  }
  const busy = setBusy(state, target, "test");
  try {
    const result = await state.client.request<AdapterConnectionsTestResult>("adapters.connections.test", {
      connectionId,
    });
    if (!busy.connected()) return;
    state.integrationsMessage = result.ok
      ? `${target}: connection test passed (${Math.max(0, Math.trunc(result.latency))}ms).`
      : `${target}: connection test failed - ${result.error || "unknown error"}`;
    await refreshAfterMutation(state);
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
  } finally {
    busy.clear();
  }
}

export async function disconnectIntegrationAdapter(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = trimOrEmpty(adapter);
  const connectionId = selectedConnectionId(state, target);
  if (!target) {
    state.integrationsError = "Select an adapter first.";
    return;
  }
  if (!connectionId) {
    state.integrationsError = "Select a connection first.";
    return;
  }
  const busy = setBusy(state, target, "disconnect");
  try {
    const result = await state.client.request<AdapterConnectionsDisconnectResult>(
      "adapters.connections.disconnect",
      {
        connectionId,
      },
    );
    if (!busy.connected()) return;
    clearSetup(state);
    state.integrationsMessage = `${target}: ${result.status}.`;
    await refreshAfterMutation(state);
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
  } finally {
    busy.clear();
  }
}

export async function backfillIntegrationAdapter(
  state: IntegrationsState,
  adapter: string,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = trimOrEmpty(adapter);
  const connectionId = selectedConnectionId(state, target);
  if (!target) {
    state.integrationsError = "Select an adapter first.";
    return;
  }
  if (!connectionId) {
    state.integrationsError = "Select a connection first.";
    return;
  }
  const busy = setBusy(state, target, "backfill");
  try {
    const since = resolveBackfillSince(selectedAdapterEntry(state));
    const result = await state.client.request<AdapterConnectionsBackfillResult>(
      "adapters.connections.backfill",
      {
        connectionId,
        since,
      },
    );
    if (!busy.connected()) return;
    state.integrationsMessage =
      result.status === "running"
        ? `${target}: backfill already running since ${result.since}.`
        : `${target}: backfill queued since ${result.since}.`;
    await refreshAfterMutation(state);
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
  } finally {
    busy.clear();
  }
}

export async function setIntegrationLivesync(
  state: IntegrationsState,
  adapter: string,
  enabled: boolean,
): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const target = trimOrEmpty(adapter);
  const connectionId = selectedConnectionId(state, target);
  if (!target) {
    state.integrationsError = "Select an adapter first.";
    return;
  }
  if (!connectionId) {
    state.integrationsError = "Select a connection first.";
    return;
  }
  const action = enabled ? "livesync_on" : "livesync_off";
  const busy = setBusy(state, target, action);
  try {
    const method = enabled ? LIVESYNC_ENABLE_METHOD : LIVESYNC_DISABLE_METHOD;
    const result = await state.client.request<AdapterConnectionsLivesyncResult>(method, {
      connectionId,
    });
    if (!busy.connected()) return;
    const live_sync = readLiveSync(result, connectionId);
    state.integrationsAdapters = state.integrationsAdapters.map((entry) =>
      entry.connectionId === connectionId ? { ...entry, live_sync } : entry,
    );
    state.integrationsMessage = `${target} · ${connectionId} · Live sync · ${liveSyncLabel(live_sync)}`;
    await refreshAfterMutation(state, true);
  } catch (error) {
    if (busy.connected()) state.integrationsError = String(error);
  } finally {
    busy.clear();
  }
}
