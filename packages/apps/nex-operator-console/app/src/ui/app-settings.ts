import type { NexusApp } from "./app.ts";
import {
  startLogsPolling,
  stopLogsPolling,
  startDebugPolling,
  stopDebugPolling,
} from "./app-polling.ts";
import { scheduleLogsScroll } from "./app-scroll.ts";
import { loadAclRequests } from "./controllers/acl-requests.ts";
import { loadInstalledApps } from "./controllers/apps.ts";
import { loadConfig, loadConfigSchema } from "./controllers/config.ts";
import { loadDebug } from "./controllers/debug.ts";
import { loadIdentitySurface } from "./controllers/identity.ts";
import { loadIngressCredentials } from "./controllers/ingress-credentials.ts";
import { loadIntegrations } from "./controllers/integrations.ts";
import { loadLogs } from "./controllers/logs.ts";
import { loadPresence } from "./controllers/presence.ts";
import { refreshRecordsSurface } from "./controllers/records.ts";
import { loadScheduleJobs } from "./controllers/schedules.ts";
import {
  inferBasePathFromPathname,
  normalizeBasePath,
  normalizePath,
  pathForTab,
  tabFromPath,
  type Tab,
} from "./navigation.ts";
import { saveSettings, type UiSettings } from "./storage.ts";
import { startThemeTransition, type ThemeTransitionContext } from "./theme-transition.ts";
import { resolveTheme, type ResolvedTheme, type ThemeMode } from "./theme.ts";

type SettingsHost = {
  settings: UiSettings;
  password?: string;
  theme: ThemeMode;
  themeResolved: ResolvedTheme;
  applySessionKey: string;
  tab: Tab;
  connected: boolean;
  logsAtBottom: boolean;
  eventLog: unknown[];
  eventLogBuffer: unknown[];
  basePath: string;
  directorySearchQuery: string;
  directorySelectedEntityId: string | null;
  themeMedia: MediaQueryList | null;
  themeMediaHandler: ((event: MediaQueryListEvent) => void) | null;
  pendingRuntimeUrl?: string | null;
};

function isMountedConsoleBasePath(basePath: string): boolean {
  return /(?:^|\/)app\/[^/]+$/i.test(normalizeBasePath(basePath));
}

function resolveConsoleMountedViewFromPath(basePath: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const base = normalizeBasePath(basePath);
  let pathname = window.location.pathname;
  if (base && pathname.startsWith(base)) {
    pathname = pathname.slice(base.length) || "/";
  }
  const head = pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.trim().toLowerCase())[0];
  switch (head) {
    case "records":
      return "records";
    case "settings":
      return "settings";
    case "connectors":
      return "connectors";
    default:
      return null;
  }
}

function shouldPreserveNestedPath(
  tab: Tab,
  currentPath: string,
  targetPath: string,
): boolean {
  if (tab !== "identity") {
    return false;
  }
  return (
    currentPath.startsWith(`${targetPath}/entity/`) ||
    currentPath.startsWith(`${targetPath}/groups/`)
  );
}

export function applySettings(host: SettingsHost, next: UiSettings) {
  const normalized = {
    ...next,
    lastActiveSessionKey: next.lastActiveSessionKey?.trim() || "",
  };
  host.settings = normalized;
  saveSettings(normalized);
  if (next.theme !== host.theme) {
    host.theme = next.theme;
    applyResolvedTheme(host, resolveTheme(next.theme));
  }
  host.applySessionKey = host.settings.lastActiveSessionKey;
}

export function applySettingsFromUrl(host: SettingsHost) {
  if (!window.location.search && !window.location.hash) {
    return;
  }
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.search);
  const hashParams = new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);

  const tokenRaw = params.get("token") ?? hashParams.get("token");
  const passwordRaw = params.get("password") ?? hashParams.get("password");
  const runtimeUrlRaw = params.get("runtimeUrl") ?? hashParams.get("runtimeUrl");
  let shouldCleanUrl = false;

  if (tokenRaw != null) {
    const token = tokenRaw.trim();
    if (token && token !== host.settings.token) {
      applySettings(host, { ...host.settings, token });
    }
    params.delete("token");
    hashParams.delete("token");
    shouldCleanUrl = true;
  }

  if (passwordRaw != null) {
    params.delete("password");
    hashParams.delete("password");
    shouldCleanUrl = true;
  }

  if (runtimeUrlRaw != null) {
    const runtimeUrl = runtimeUrlRaw.trim();
    if (runtimeUrl && runtimeUrl !== host.settings.runtimeUrl) {
      host.pendingRuntimeUrl = runtimeUrl;
    }
    params.delete("runtimeUrl");
    hashParams.delete("runtimeUrl");
    shouldCleanUrl = true;
  }

  if (!shouldCleanUrl) {
    return;
  }
  url.search = params.toString();
  const nextHash = hashParams.toString();
  url.hash = nextHash ? `#${nextHash}` : "";
  window.history.replaceState({}, "", url.toString());
}

function activateTab(host: SettingsHost, next: Tab) {
  if (host.tab !== next) {
    host.tab = next;
  }
  if (next === "system" && (host as unknown as NexusApp).systemSubTab === "logs") {
    startLogsPolling(host as unknown as Parameters<typeof startLogsPolling>[0]);
  } else {
    stopLogsPolling(host as unknown as Parameters<typeof stopLogsPolling>[0]);
  }
  if (next === "system" && (host as unknown as NexusApp).systemSubTab === "debug") {
    startDebugPolling(host as unknown as Parameters<typeof startDebugPolling>[0]);
  } else {
    stopDebugPolling(host as unknown as Parameters<typeof stopDebugPolling>[0]);
  }
}

export function setTab(host: SettingsHost, next: Tab) {
  activateTab(host, next);
  void refreshActiveTab(host);
  syncUrlWithTab(host, next, false);
}

export function setTheme(host: SettingsHost, next: ThemeMode, context?: ThemeTransitionContext) {
  const applyTheme = () => {
    host.theme = next;
    applySettings(host, { ...host.settings, theme: next });
    applyResolvedTheme(host, resolveTheme(next));
  };
  startThemeTransition({
    nextTheme: next,
    applyTheme,
    context,
    currentTheme: host.theme,
  });
}

export async function refreshActiveTab(host: SettingsHost) {
  // ─── Primary tabs ────────────────────────────────────────────
  if (host.tab === "home") {
    await Promise.all([
      loadOverview(host),
      loadAclRequests(host as unknown as Parameters<typeof loadAclRequests>[0]),
      loadIdentitySurface(host as unknown as Parameters<typeof loadIdentitySurface>[0]),
    ]);
  }
  if (host.tab === "identity") {
    await loadIdentitySurface(host as unknown as Parameters<typeof loadIdentitySurface>[0]);
  }
  if (host.tab === "integrations") {
    const consoleView =
      (host as unknown as NexusApp & { consoleTab?: string }).consoleTab ??
      resolveConsoleMountedViewFromPath(host.basePath);
    if (consoleView === "records") {
      await refreshRecordsSurface(host as unknown as Parameters<typeof refreshRecordsSurface>[0]);
      return;
    }
    await loadIntegrations(host as unknown as Parameters<typeof loadIntegrations>[0]);
    await loadIngressCredentials(host as unknown as Parameters<typeof loadIngressCredentials>[0]);
    await loadInstalledApps(host as unknown as Parameters<typeof loadInstalledApps>[0]);
  }
  if (host.tab === "operations") {
    await loadScheduleJobs(host as unknown as NexusApp);
  }
  // ─── System sub-views ────────────────────────────────────────
  if (host.tab === "system") {
    const systemSubTab = (host as unknown as NexusApp).systemSubTab;
    if (systemSubTab === "overview") {
      await loadOverview(host);
    }
    if (systemSubTab === "config") {
      await loadConfigSchema(host as unknown as NexusApp);
      await loadConfig(host as unknown as NexusApp);
    }
    if (systemSubTab === "debug") {
      await loadDebug(host as unknown as NexusApp);
      host.eventLog = host.eventLogBuffer;
    }
    if (systemSubTab === "logs") {
      host.logsAtBottom = true;
      await loadLogs(host as unknown as NexusApp, { reset: true });
      scheduleLogsScroll(host as unknown as Parameters<typeof scheduleLogsScroll>[0], true);
    }
  }
}

export function inferBasePath() {
  if (typeof window === "undefined") {
    return "";
  }
  const configured = window.__NEXUS_OPERATOR_CONSOLE_BASE_PATH__;
  if (typeof configured === "string" && configured.trim()) {
    return normalizeBasePath(configured);
  }
  return inferBasePathFromPathname(window.location.pathname);
}

export function syncThemeWithSettings(host: SettingsHost) {
  host.theme = host.settings.theme ?? "system";
  applyResolvedTheme(host, resolveTheme(host.theme));
}

export function applyResolvedTheme(host: SettingsHost, resolved: ResolvedTheme) {
  host.themeResolved = resolved;
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

export function attachThemeListener(host: SettingsHost) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return;
  }
  host.themeMedia = window.matchMedia("(prefers-color-scheme: dark)");
  host.themeMediaHandler = (event) => {
    if (host.theme !== "system") {
      return;
    }
    applyResolvedTheme(host, event.matches ? "dark" : "light");
  };
  if (typeof host.themeMedia.addEventListener === "function") {
    host.themeMedia.addEventListener("change", host.themeMediaHandler);
    return;
  }
  const legacy = host.themeMedia as MediaQueryList & {
    addListener: (cb: (event: MediaQueryListEvent) => void) => void;
  };
  legacy.addListener(host.themeMediaHandler);
}

export function detachThemeListener(host: SettingsHost) {
  if (!host.themeMedia || !host.themeMediaHandler) {
    return;
  }
  if (typeof host.themeMedia.removeEventListener === "function") {
    host.themeMedia.removeEventListener("change", host.themeMediaHandler);
    return;
  }
  const legacy = host.themeMedia as MediaQueryList & {
    removeListener: (cb: (event: MediaQueryListEvent) => void) => void;
  };
  legacy.removeListener(host.themeMediaHandler);
  host.themeMedia = null;
  host.themeMediaHandler = null;
}

export function syncTabWithLocation(host: SettingsHost, replace: boolean) {
  if (typeof window === "undefined") {
    return;
  }
  const resolved = tabFromPath(window.location.pathname, host.basePath) ?? "home";
  setTabFromRoute(host, resolved);
  if (!isMountedConsoleBasePath(host.basePath)) {
    syncUrlWithTab(host, resolved, replace, { preserveNestedPath: true });
  }
}

export function onPopState(host: SettingsHost) {
  if (typeof window === "undefined") {
    return;
  }
  const resolvedRaw = tabFromPath(window.location.pathname, host.basePath);
  const resolved = resolvedRaw ?? null;
  if (!resolved) {
    return;
  }

  setTabFromRoute(host, resolved);
}

export function setTabFromRoute(host: SettingsHost, next: Tab) {
  activateTab(host, next);
  if (host.connected) {
    void refreshActiveTab(host);
  }
}

export function syncUrlWithTab(
  host: SettingsHost,
  tab: Tab,
  replace: boolean,
  opts?: { preserveNestedPath?: boolean },
) {
  if (typeof window === "undefined") {
    return;
  }
  const targetPath = normalizePath(pathForTab(tab, host.basePath));
  const currentPath = normalizePath(window.location.pathname);
  const url = new URL(window.location.href);

  const keepCurrentPath =
    opts?.preserveNestedPath && shouldPreserveNestedPath(tab, currentPath, targetPath);

  if (currentPath !== targetPath && !keepCurrentPath) {
    url.pathname = targetPath;
  }

  if (replace) {
    window.history.replaceState({}, "", url.toString());
  } else {
    window.history.pushState({}, "", url.toString());
  }
}

export async function loadOverview(host: SettingsHost) {
  await Promise.all([
    loadIntegrations(host as unknown as NexusApp),
    loadIngressCredentials(host as unknown as NexusApp),
    loadPresence(host as unknown as NexusApp),
    loadScheduleJobs(host as unknown as NexusApp),
  ]);
}
