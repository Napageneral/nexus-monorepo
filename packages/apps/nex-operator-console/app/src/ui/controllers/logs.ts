import type { RuntimeBrowserClient } from "../runtime.ts";
import type { LogEntry, LogLevel } from "../types.ts";

export type LogsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  logsLoading: boolean;
  logsError: string | null;
  logsCursor: number | null;
  logsFile: string | null;
  logsEntries: LogEntry[];
  logsTruncated: boolean;
  logsLastFetchAt: number | null;
  logsLimit: number;
  logsMaxBytes: number;
};

const LOG_BUFFER_LIMIT = 2000;
const LEVELS = new Set<LogLevel>(["trace", "debug", "info", "warn", "error", "fatal"]);

function asString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function parseContext(value: string | null) {
  const trimmed = value?.trim();
  if (!trimmed?.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeLevel(value: unknown): LogLevel | null {
  if (typeof value !== "string") {
    return null;
  }
  const lowered = value.toLowerCase() as LogLevel;
  return LEVELS.has(lowered) ? lowered : null;
}

export function parseLogLine(line: string): LogEntry {
  if (!line.trim()) {
    return { raw: line, message: line };
  }
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    const meta =
      obj && typeof obj._meta === "object" && obj._meta !== null
        ? (obj._meta as Record<string, unknown>)
        : null;
    const time = asString(obj.time) ?? asString(meta?.date);
    const level = normalizeLevel(meta?.logLevelName ?? meta?.level);
    const first = asString(obj["0"]);
    const context = first ?? asString(meta?.name);
    const parsed = parseContext(context);
    let subsystem = asString(parsed?.subsystem) ?? asString(parsed?.module);
    if (!subsystem && context && context.length < 120) {
      subsystem = context;
    }

    const message = asString(obj["1"]) ?? (parsed ? null : first) ?? asString(obj.message);
    return {
      raw: line,
      time,
      level,
      subsystem,
      message: message ?? line,
      meta: meta ?? undefined,
    };
  } catch {
    return { raw: line, message: line };
  }
}

// A manual reload supersedes a poll, even if both start from the same cursor.
const pending = new WeakMap<LogsState, object>();

export async function loadLogs(state: LogsState, opts?: { reset?: boolean; quiet?: boolean }) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.logsLoading || (opts?.quiet && pending.has(state))) {
    return;
  }
  const client = state.client;
  const token = {};
  pending.set(state, token);
  const current = () => pending.get(state) === token && state.client === client && state.connected;
  if (!opts?.quiet) {
    state.logsLoading = true;
  }
  state.logsError = null;
  try {
    const res = await client.request("logs.tail", {
      cursor: opts?.reset ? undefined : (state.logsCursor ?? undefined),
      limit: state.logsLimit,
      maxBytes: state.logsMaxBytes,
    });
    if (!current()) return;
    const payload = res as {
      file?: string;
      cursor?: number;
      size?: number;
      lines?: unknown;
      truncated?: boolean;
      reset?: boolean;
    };
    const lines = Array.isArray(payload.lines)
      ? payload.lines.filter((line) => typeof line === "string")
      : [];
    const entries = lines.map(parseLogLine);
    const shouldReset = Boolean(opts?.reset || payload.reset || state.logsCursor == null);
    state.logsEntries = shouldReset
      ? entries
      : [...state.logsEntries, ...entries].slice(-LOG_BUFFER_LIMIT);
    if (typeof payload.cursor === "number") {
      state.logsCursor = payload.cursor;
    }
    if (typeof payload.file === "string") {
      state.logsFile = payload.file;
    }
    state.logsTruncated = Boolean(payload.truncated);
    state.logsLastFetchAt = Date.now();
  } catch (err) {
    if (current()) state.logsError = String(err);
  } finally {
    if (pending.get(state) === token) pending.delete(state);
    if (!opts?.quiet) {
      state.logsLoading = false;
    }
  }
}
