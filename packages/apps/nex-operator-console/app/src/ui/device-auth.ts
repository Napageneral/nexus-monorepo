export type DeviceAuthEntry = {
  token: string;
  role: string;
  scopes: string[];
  updatedAtMs: number;
};

type DeviceAuthStore = {
  version: 1;
  deviceId: string;
  tokens: Record<string, DeviceAuthEntry>;
};

const STORAGE_KEY = "nexus.device.auth";
const LEGACY_STORAGE_KEY = "nexus.device.auth.v1";

function normalizeScopes(scopes: string[] | undefined): string[] {
  if (!Array.isArray(scopes)) {
    return [];
  }
  const unique = new Set(Array.from(scopes, (scope) => scope.trim()).filter(Boolean));
  return [...unique].toSorted();
}

function readStore(deviceId: string): DeviceAuthStore | null {
  try {
    const raw =
      window.localStorage.getItem(STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as DeviceAuthStore;
    if (parsed?.version !== 1 || typeof parsed.deviceId !== "string" || !parsed.deviceId) {
      return null;
    }
    if (!parsed.tokens || typeof parsed.tokens !== "object") {
      return null;
    }
    if (!window.localStorage.getItem(STORAGE_KEY)) {
      persistStore(parsed);
    }
    return parsed.deviceId === deviceId ? parsed : null;
  } catch {
    return null;
  }
}

function persistStore(store: DeviceAuthStore) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  window.localStorage.removeItem(LEGACY_STORAGE_KEY);
}

function writeStore(store: DeviceAuthStore) {
  try {
    persistStore(store);
  } catch {
    console.warn("[console] Could not save device authentication changes");
  }
}

export function loadDeviceAuthToken(params: {
  deviceId: string;
  role: string;
}): DeviceAuthEntry | null {
  const store = readStore(params.deviceId);
  if (!store) {
    return null;
  }
  const entry = store.tokens[params.role.trim()];
  return typeof entry?.token === "string" ? entry : null;
}

export function storeDeviceAuthToken(params: {
  deviceId: string;
  role: string;
  token: string;
  scopes?: string[];
}): DeviceAuthEntry {
  const role = params.role.trim();
  const deviceId = params.deviceId;
  const tokens = { ...readStore(deviceId)?.tokens };
  const entry: DeviceAuthEntry = {
    token: params.token,
    role,
    scopes: normalizeScopes(params.scopes),
    updatedAtMs: Date.now(),
  };
  tokens[role] = entry;
  writeStore({ version: 1, deviceId, tokens });
  return entry;
}

export function clearDeviceAuthToken(params: { deviceId: string; role: string }) {
  const store = readStore(params.deviceId);
  if (!store) {
    return;
  }
  const role = params.role.trim();
  if (!store.tokens[role]) {
    return;
  }
  const tokens = { ...store.tokens };
  delete tokens[role];
  writeStore({ ...store, tokens });
}
