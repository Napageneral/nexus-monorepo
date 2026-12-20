const KEY = "nexus.control.settings";
const LEGACY_KEY = "nexus.control.settings.v1";

import type { ThemeMode } from "./theme.ts";

export type UiSettings = {
  runtimeUrl: string;
  token: string;
  conversationId: string;
  lastActiveSessionKey: string;
  theme: ThemeMode;
  chatFocusMode: boolean;
  chatShowThinking: boolean;
  splitRatio: number; // Sidebar split ratio (0.4 to 0.7, default 0.6)
  navCollapsed: boolean; // Collapsible sidebar state
  navGroupsCollapsed: Record<string, boolean>; // Which nav groups are collapsed
};

export function loadSettings(): UiSettings {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const defaults: UiSettings = {
    runtimeUrl: `${proto}://${location.host}`,
    token: "",
    conversationId: "",
    lastActiveSessionKey: "",
    theme: "system",
    chatFocusMode: false,
    chatShowThinking: true,
    splitRatio: 0.6,
    navCollapsed: false,
    navGroupsCollapsed: {},
  };

  try {
    const raw = localStorage.getItem(KEY) ?? localStorage.getItem(LEGACY_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<UiSettings>;
    const trimmed = (value: unknown, fallback: string) =>
      typeof value === "string" ? value.trim() || fallback : fallback;
    const flag = (value: unknown, fallback: boolean) =>
      typeof value === "boolean" ? value : fallback;
    const { theme, splitRatio, navGroupsCollapsed } = parsed;
    const resolved: UiSettings = {
      runtimeUrl: trimmed(parsed.runtimeUrl, defaults.runtimeUrl),
      token: typeof parsed.token === "string" ? parsed.token : defaults.token,
      conversationId: trimmed(parsed.conversationId, defaults.conversationId),
      lastActiveSessionKey: trimmed(parsed.lastActiveSessionKey, defaults.lastActiveSessionKey),
      theme: theme === "light" || theme === "dark" ? theme : defaults.theme,
      chatFocusMode: flag(parsed.chatFocusMode, defaults.chatFocusMode),
      chatShowThinking: flag(parsed.chatShowThinking, defaults.chatShowThinking),
      splitRatio: typeof splitRatio === "number" && splitRatio >= 0.4 && splitRatio <= 0.7
        ? splitRatio
        : defaults.splitRatio,
      navCollapsed: flag(parsed.navCollapsed, defaults.navCollapsed),
      navGroupsCollapsed: typeof navGroupsCollapsed === "object" && navGroupsCollapsed !== null
        ? navGroupsCollapsed
        : defaults.navGroupsCollapsed,
    };
    if (!localStorage.getItem(KEY)) {
      localStorage.setItem(KEY, JSON.stringify(resolved));
      localStorage.removeItem(LEGACY_KEY);
    }
    return resolved;
  } catch {
    return defaults;
  }
}

export function saveSettings(next: UiSettings) {
  localStorage.setItem(KEY, JSON.stringify(next));
}
