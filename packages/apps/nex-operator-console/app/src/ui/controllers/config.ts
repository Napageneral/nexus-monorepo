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

async function requestConfig(state: ConfigState, method: keyof typeof busyFlags) {
  if (!state.client || !state.connected || (method === "config.schema" && state.configSchemaLoading)) {
    return;
  }
  const busy = busyFlags[method];
  state[busy] = true;
  if (method !== "config.schema") {
    state.lastError = null;
  }
  try {
    if (method === "config.get") {
      applyConfigSnapshot(state, await state.client.request<ConfigSnapshot>(method, {}));
    } else if (method === "config.schema") {
      applyConfigSchema(state, await state.client.request<ConfigSchemaResponse>(method, {}));
    } else {
      await state.client.request(method, { sessionId: state.applySessionKey });
    }
  } catch (err) {
    state.lastError = String(err);
  } finally {
    state[busy] = false;
  }
}

export function applyConfigSchema(state: ConfigState, res: ConfigSchemaResponse) {
  state.configSchema = res.schema ?? null;
  state.configUiHints = res.uiHints ?? {};
  state.configSchemaVersion = res.version ?? null;
}

export function applyConfigSnapshot(state: ConfigState, snapshot: ConfigSnapshot) {
  state.configSnapshot = snapshot;
  const rawFromSnapshot =
    typeof snapshot.raw === "string"
      ? snapshot.raw
      : snapshot.config && typeof snapshot.config === "object"
        ? serializeConfigForm(snapshot.config)
        : state.configRaw;
  state.configRaw =
    state.configFormDirty && state.configFormMode !== "raw" && state.configForm
      ? serializeConfigForm(state.configForm)
      : rawFromSnapshot;
  state.configValid = typeof snapshot.valid === "boolean" ? snapshot.valid : null;
  state.configIssues = Array.isArray(snapshot.issues) ? snapshot.issues : [];

  if (!state.configFormDirty) {
    state.configForm = cloneConfigObject(snapshot.config ?? {});
    state.configFormOriginal = cloneConfigObject(snapshot.config ?? {});
    state.configRawOriginal = rawFromSnapshot;
  }
}

export function saveConfig(state: ConfigState) {
  return submitConfig(state, "config.set");
}

export function applyConfig(state: ConfigState) {
  return submitConfig(state, "config.apply");
}

async function submitConfig(state: ConfigState, method: "config.set" | "config.apply") {
  if (!state.client || !state.connected) {
    return;
  }
  const busy = method === "config.set" ? "configSaving" : "configApplying";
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
      return;
    }
    const params =
      method === "config.apply" ? { raw, baseHash, sessionId: state.applySessionKey } : { raw, baseHash };
    await state.client.request(method, params);
    state.configFormDirty = false;
    await loadConfig(state);
  } catch (err) {
    state.lastError = String(err);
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
