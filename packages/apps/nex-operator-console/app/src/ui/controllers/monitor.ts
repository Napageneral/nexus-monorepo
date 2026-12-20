import type { MonitorOperation, MonitorOperationsStatsResult } from "../types.ts";

type MonitorState = {
  client: { request: <T>(method: string, params?: unknown) => Promise<T> } | null;
  connected: boolean;
  monitorHistoryOps: MonitorOperation[];
  monitorHistoryTotal: number;
  monitorHistoryLoading: boolean;
  monitorHistoryError: string | null;
  monitorStats: MonitorOperationsStatsResult | null;
  monitorStatsLoading: boolean;
  requestUpdate?: () => void;
};

type RawMonitorOperation = {
  requestId?: unknown;
  request_id?: unknown;
  method?: unknown;
  action?: unknown;
  resource?: unknown;
  permission?: unknown;
  callerEntityId?: unknown;
  sender_entity_id?: unknown;
  phase?: unknown;
  startedAt?: unknown;
  created_at?: unknown;
  latencyMs?: unknown;
  latency_ms?: unknown;
  error?: unknown;
};

type RawMonitorOperationsListResult = {
  operations?: unknown;
  total?: unknown;
};

type StatsField =
  | keyof MonitorOperationsStatsResult
  | "since" | "until" | "total" | "completed" | "failed";

type RawMonitorOperationsStatsResult = Partial<Record<StatsField, unknown>>;

function toNumber(value: unknown, fallback = 0): number {
  return toNullableNumber(value) ?? fallback;
}

function toNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toTimestamp(value: unknown): number | null {
  if (typeof value !== "string") {
    return toNullableNumber(value);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return toNullableNumber(Number(trimmed)) ?? toNullableNumber(Date.parse(trimmed));
}

function toOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeMonitorOperation(raw: RawMonitorOperation): MonitorOperation {
  const phase =
    raw.phase === "started" || raw.phase === "completed" || raw.phase === "failed"
      ? raw.phase
      : "completed";
  return {
    requestId: toOptionalString(raw.requestId) ?? toOptionalString(raw.request_id) ?? "",
    method: toOptionalString(raw.method) ?? "",
    action: toOptionalString(raw.action) ?? "",
    resource: toOptionalString(raw.resource) ?? "",
    permission: toOptionalString(raw.permission) ?? "",
    callerEntityId: toOptionalString(raw.callerEntityId) ?? toOptionalString(raw.sender_entity_id),
    phase,
    startedAt: toTimestamp(raw.startedAt ?? raw.created_at),
    latencyMs: toNullableNumber(raw.latencyMs ?? raw.latency_ms),
    error: toOptionalString(raw.error),
  };
}

function normalizeMonitorStats(
  raw: RawMonitorOperationsStatsResult | null | undefined,
): MonitorOperationsStatsResult {
  const since = toNumber(raw?.since);
  const until = toNumber(raw?.until);
  const totalOperations = toNumber(raw?.totalOperations ?? raw?.total);
  const completedCount = toNumber(raw?.completedCount ?? raw?.completed);
  const failedCount = toNumber(raw?.failedCount ?? raw?.failed);
  const durationMinutes = until > since ? (until - since) / 60_000 : 0;
  const operationsPerMinute =
    durationMinutes > 0 ? Number((totalOperations / durationMinutes).toFixed(1)) : 0;

  const topMethodsRaw = Array.isArray(raw?.topMethods) ? raw.topMethods : [];
  const topErrorsRaw = Array.isArray(raw?.topErrors) ? raw.topErrors : [];
  return {
    totalOperations,
    completedCount,
    failedCount,
    avgLatencyMs: toNumber(raw?.avgLatencyMs),
    p95LatencyMs: toNumber(raw?.p95LatencyMs),
    operationsPerMinute: toNumber(raw?.operationsPerMinute, operationsPerMinute),
    topMethods: topMethodsRaw.map((entry) => {
      const row = entry as { method?: unknown; count?: unknown; cnt?: unknown; avgLatencyMs?: unknown };
      return {
        method: toOptionalString(row.method) ?? "",
        count: toNumber(row.count ?? row.cnt),
        avgLatencyMs: toNumber(row.avgLatencyMs),
      };
    }),
    topErrors: topErrorsRaw.map((entry) => {
      const row = entry as { method?: unknown; error?: unknown; count?: unknown; cnt?: unknown };
      return {
        method: toOptionalString(row.method) ?? "",
        error: toOptionalString(row.error) ?? "",
        count: toNumber(row.count ?? row.cnt),
      };
    }),
  };
}

const historyReads = new WeakMap<MonitorState, symbol>();
const statsReads = new WeakMap<MonitorState, symbol>();

export async function loadMonitorHistory(
  state: MonitorState,
  filters?: {
    method?: string;
    action?: string;
    status?: string;
    since?: number;
    until?: number;
    limit?: number;
    offset?: number;
  },
): Promise<void> {
  if (!state.client || !state.connected) return;
  const client = state.client;
  const read = Symbol();
  historyReads.set(state, read);
  const current = () => historyReads.get(state) === read && state.client === client && state.connected;
  try {
    state.monitorHistoryLoading = true;
    state.monitorHistoryError = null;
    const result = await state.client.request<RawMonitorOperationsListResult>(
      "monitor.operations.list",
      filters ?? {},
    );
    if (!current()) return;
    state.monitorHistoryOps = Array.isArray(result?.operations)
      ? result.operations.map(normalizeMonitorOperation)
      : [];
    state.monitorHistoryTotal = toNumber(result?.total);
  } catch (error) {
    if (!current()) return;
    state.monitorHistoryError = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) {
      state.monitorHistoryLoading = false;
      state.requestUpdate?.();
    }
  }
}

export async function loadMonitorStats(state: MonitorState): Promise<void> {
  if (!state.client || !state.connected) return;
  const client = state.client;
  const read = Symbol();
  statsReads.set(state, read);
  const current = () => statsReads.get(state) === read && state.client === client && state.connected;
  try {
    state.monitorStatsLoading = true;
    const result = await state.client.request<RawMonitorOperationsStatsResult>(
      "monitor.operations.stats",
      {},
    );
    if (!current()) return;
    state.monitorStats = normalizeMonitorStats(result ?? null);
  } catch {
    // Stats are supplementary; history remains available when this request fails.
  } finally {
    if (current()) {
      state.monitorStatsLoading = false;
      state.requestUpdate?.();
    }
  }
}
