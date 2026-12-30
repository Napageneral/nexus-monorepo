export type InstalledApp = {
  id: string;
  version?: string | null;
  display_name?: string | null;
  description?: string | null;
  package_dir?: string | null;
  status?: string | null;
};

export type InstalledAppMethod = {
  name: string;
  action?: string | null;
  description?: string | null;
  service?: string | null;
};

export type AppsState = {
  client: {
    request<T = unknown>(method: string, params?: unknown): Promise<T>;
  } | null;
  connected: boolean;
  appsLoading: boolean;
  appsError: string | null;
  installedApps: InstalledApp[];
  selectedAppId: string;
  appMethodsLoading: boolean;
  appMethodsError: string | null;
  appMethods: InstalledAppMethod[];
};

const pendingMethods = new WeakMap<AppsState, object>();

function selectedAppId(state: AppsState) {
  const selected = state.selectedAppId.trim();
  if (selected && state.installedApps.some((app) => app.id === selected)) {
    return selected;
  }
  return state.installedApps[0]?.id ?? "";
}

export async function loadInstalledApps(state: AppsState) {
  const client = state.client;
  if (!client || !state.connected || state.appsLoading) {
    return;
  }
  state.appsLoading = true;
  state.appsError = null;
  try {
    const result = await client.request<{ apps?: InstalledApp[] }>("apps.list", {});
    if (state.client !== client || !state.connected) return;
    state.installedApps = Array.isArray(result?.apps) ? result.apps : [];
    await loadInstalledAppMethods(state, selectedAppId(state));
  } catch (error) {
    if (state.client !== client || !state.connected) return;
    state.appsError = error instanceof Error ? error.message : String(error);
  } finally {
    state.appsLoading = false;
  }
}

export async function loadInstalledAppMethods(state: AppsState, id: string) {
  const trimmed = id.trim();
  if (!trimmed) {
    pendingMethods.delete(state);
    state.selectedAppId = "";
    state.appMethods = [];
    state.appMethodsError = null;
    state.appMethodsLoading = false;
    return;
  }
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  const token = {};
  pendingMethods.set(state, token);
  const current = () =>
    pendingMethods.get(state) === token &&
    state.client === client &&
    state.connected &&
    state.selectedAppId === trimmed;

  if (state.selectedAppId !== trimmed) state.appMethods = [];
  state.selectedAppId = trimmed;
  state.appMethodsLoading = true;
  state.appMethodsError = null;
  try {
    const result = await client.request<{ methods?: InstalledAppMethod[] }>(
      "apps.methods",
      { id: trimmed },
    );
    if (current()) {
      state.appMethods = Array.isArray(result?.methods) ? result.methods : [];
    }
  } catch (error) {
    if (current()) {
      state.appMethodsError = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (pendingMethods.get(state) === token) {
      pendingMethods.delete(state);
      state.appMethodsLoading = false;
    }
  }
}
