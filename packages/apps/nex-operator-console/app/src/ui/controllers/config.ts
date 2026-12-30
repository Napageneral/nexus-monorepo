import type { RuntimeBrowserClient } from "../runtime.ts";
import type { ConfigSchemaResponse, ConfigSnapshot, ConfigUiHints } from "../types.ts";
import {
  cloneConfigObject,
  removePathValue,
  serializeConfigForm,
  setPathValue,
} from "./config/form-utils.ts";

export type ConfigState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  applySessionKey: string;
  configLoading: boolean;
  configRaw: string;
  configRawOriginal: string;
  configValid: boolean | null;
  configIssues: unknown[];
  configSaving: boolean;
  configApplying: boolean;
  updateRunning: boolean;
  configSnapshot: ConfigSnapshot | null;
  configSchema: unknown;
  configSchemaVersion: string | null;
  configSchemaLoading: boolean;
  configUiHints: ConfigUiHints;
  configForm: Record<string, unknown> | null;
  configFormOriginal: Record<string, unknown> | null;
  configFormDirty: boolean;
  configFormMode: "form" | "raw";
  configSearchQuery: string;
  configActiveSection: string | null;
  configActiveSubsection: string | null;
  lastError: string | null;
};

export function loadConfig(state: ConfigState) {
  return requestConfig(state, "config.get");
}

export function loadConfigSchema(state: ConfigState) {
  return requestConfig(state, "config.schema");
}

const busyFlags = {
  "config.get": "configLoading",
  "config.schema": "configSchemaLoading",
  "update.run": "updateRunning",
} as const;

// A refresh after a save must supersede any earlier snapshot still in flight.
const snapshots = new WeakMap<ConfigState, object>();

async function requestConfig(state: ConfigState, method: keyof typeof busyFlags, submittedRaw?: string) {
  const client = state.client;
  const busy = busyFlags[method];
  if (!client || !state.connected || (method !== "config.get" && state[busy])) {
    return;
  }
  const token = {};
  if (method === "config.get") snapshots.set(state, token);
  const ownsRequest = () => method !== "config.get" || snapshots.get(state) === token;
  const current = () => ownsRequest() && state.client === client && state.connected;
  state[busy] = true;
  if (method !== "config.schema") {
    state.lastError = null;
  }
  try {
    if (method === "config.get") {
      const snapshot = await client.request<ConfigSnapshot>(method, {});
      if (current()) applyConfigSnapshot(state, snapshot, submittedRaw);
    } else if (method === "config.schema") {
      const schema = await client.request<ConfigSchemaResponse>(method, {});
      if (current()) applyConfigSchema(state, schema);
    } else {
      await client.request(method, { sessionId: state.applySessionKey });
    }
  } catch (err) {
    if (current()) state.lastError = String(err);
  } finally {
    if (ownsRequest()) {
      if (method === "config.get") snapshots.delete(state);
      state[busy] = false;
    }
  }
}

export function applyConfigSchema(state: ConfigState, res: ConfigSchemaResponse) {
  state.configSchema = res.schema ?? null;
  state.configUiHints = res.uiHints ?? {};
  state.configSchemaVersion = res.version ?? null;
}

function matchesSubmission(snapshot: ConfigSnapshot, submittedRaw: string) {
  if (snapshot.raw === submittedRaw) return true;
  try {
    // A form submission may come back as compact JSON, or only as parsed config.
    const content = snapshot.raw == null ? snapshot.config : JSON.parse(snapshot.raw);
    return JSON.stringify(content) === JSON.stringify(JSON.parse(submittedRaw));
  } catch {
    // Non-JSON raw edits require an exact match.
    return false;
  }
}

export function applyConfigSnapshot(state: ConfigState, snapshot: ConfigSnapshot, submittedRaw?: string) {
  if (state.configFormDirty) {
    if (state.configFormMode === "form" && state.configForm) {
      state.configRaw = serializeConfigForm(state.configForm);
    }
    // Only our own confirmed write can move the base underneath a newer edit.
    if (!snapshot.hash || submittedRaw === undefined || !matchesSubmission(snapshot, submittedRaw)) {
      return;
    }
  }
  state.configSnapshot = snapshot;
  const rawFromSnapshot =
    typeof snapshot.raw === "string"
      ? snapshot.raw
      : snapshot.config && typeof snapshot.config === "object"
        ? serializeConfigForm(snapshot.config)
        : state.configRaw;
  state.configValid = typeof snapshot.valid === "boolean" ? snapshot.valid : null;
  state.configIssues = Array.isArray(snapshot.issues) ? snapshot.issues : [];
  state.configFormOriginal = cloneConfigObject(snapshot.config ?? {});
  state.configRawOriginal = rawFromSnapshot;

  if (!state.configFormDirty) {
    state.configRaw = rawFromSnapshot;
    state.configForm = cloneConfigObject(snapshot.config ?? {});
  }
}

export function saveConfig(state: ConfigState) {
  return submitConfig(state, "config.set");
}

export function applyConfig(state: ConfigState) {
  return submitConfig(state, "config.apply");
}

async function submitConfig(state: ConfigState, method: "config.set" | "config.apply") {
  if (!state.client || !state.connected || state.configSaving || state.configApplying) {
    return false;
  }
  const busy = method === "config.set" ? "configSaving" : "configApplying";
  const client = state.client;
  state[busy] = true;
  state.lastError = null;
  try {
    const raw =
      state.configFormMode === "form" && state.configForm
        ? serializeConfigForm(state.configForm)
        : state.configRaw;
    const baseHash = state.configSnapshot?.hash;
    if (!baseHash) {
      state.lastError = "Config hash missing; reload and retry.";
      return false;
    }
    const params =
      method === "config.apply" ? { raw, baseHash, sessionId: state.applySessionKey } : { raw, baseHash };
    const form = state.configForm;
    const draft = state.configRaw;
    await client.request(method, params);
    if (state.client !== client || !state.connected) return false;
    state.configFormDirty = state.configForm !== form || state.configRaw !== draft;
    await requestConfig(state, "config.get", raw);
    return state.client === client && state.connected && !state.lastError;
  } catch (err) {
    if (state.client === client && state.connected) state.lastError = String(err);
    return false;
  } finally {
    state[busy] = false;
  }
}

export function runUpdate(state: ConfigState) {
  return requestConfig(state, "update.run");
}

export function updateConfigFormValue(
  state: ConfigState,
  path: Array<string | number>,
  value: unknown,
) {
  editConfigForm(state, (base) => setPathValue(base, path, value));
}

export function removeConfigFormValue(state: ConfigState, path: Array<string | number>) {
  editConfigForm(state, (base) => removePathValue(base, path));
}

function editConfigForm(state: ConfigState, edit: (base: Record<string, unknown>) => void) {
  const base = cloneConfigObject(state.configForm ?? state.configSnapshot?.config ?? {});
  edit(base);
  state.configForm = base;
  state.configFormDirty = true;
  if (state.configFormMode === "form") {
    state.configRaw = serializeConfigForm(base);
  }
}
