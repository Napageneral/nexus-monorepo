import type { IconName } from "./icons.js";

// ─── Primary tabs (shown in main sidebar navigation) ────────────────────
export const TAB_GROUPS = [
  {
    label: "Operator",
    tabs: ["home", "identity", "agents", "operations", "memory", "integrations", "console"],
  },
  { label: "System", tabs: ["system"] },
] as const;

// ─── Tab type ────────────────────────────────────────────────────────────
export type Tab =
  // Primary tabs
  "home" | "console" | "identity" | "agents" | "operations" | "memory" | "integrations" | "system";

// ─── Path mapping ────────────────────────────────────────────────────────
const TAB_PATHS: Record<Tab, string> = {
  home: "/home",
  console: "/console",
  identity: "/identity",
  agents: "/agents",
  operations: "/operations",
  memory: "/memory",
  integrations: "/integrations",
  system: "/system",
};

const PATH_TO_TAB = new Map(Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab as Tab]));
const MOUNTED_TAB_PATHS: Record<Tab, string> = {
  ...TAB_PATHS,
  console: "/chat",
};
const MOUNTED_PATH_TO_TAB = new Map(
  Object.entries(MOUNTED_TAB_PATHS).map(([tab, route]) => [route, tab as Tab]),
);
const MOUNTED_ROUTE_ALIASES = new Map<string, Tab>([
  ["/connectors", "integrations"],
  ["/records", "integrations"],
  ["/agents", "agents"],
  ["/monitor", "system"],
  ["/settings", "system"],
  ["/jobs", "operations"],
  ["/identity", "identity"],
  ["/memory", "memory"],
]);

// ─── Path utilities ──────────────────────────────────────────────────────

export function normalizeBasePath(basePath: string): string {
  if (!basePath) {
    return "";
  }
  let base = basePath.trim();
  if (!base.startsWith("/")) {
    base = `/${base}`;
  }
  if (base === "/") {
    return "";
  }
  if (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  return base;
}

export function normalizePath(path: string): string {
  if (!path) {
    return "/";
  }
  let normalized = path.trim();
  if (!normalized.startsWith("/")) {
    normalized = `/${normalized}`;
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isMountedAppBasePath(basePath: string): boolean {
  return /(?:^|\/)app\/[^/]+$/i.test(normalizeBasePath(basePath));
}

function tabPathMapForBasePath(basePath: string): Map<string, Tab> {
  return isMountedAppBasePath(basePath)
    ? new Map([...MOUNTED_PATH_TO_TAB.entries(), ...MOUNTED_ROUTE_ALIASES.entries()])
    : PATH_TO_TAB;
}

function pathForResolvedTab(tab: Tab, basePath = ""): string {
  if (isMountedAppBasePath(basePath)) {
    return MOUNTED_TAB_PATHS[tab] ?? TAB_PATHS[tab];
  }
  return TAB_PATHS[tab];
}

export function pathForTab(tab: Tab, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  const path = pathForResolvedTab(tab, base);
  return base ? `${base}${path}` : path;
}

export function tabFromPath(pathname: string, basePath = ""): Tab | null {
  const base = normalizeBasePath(basePath);
  const pathToTab = tabPathMapForBasePath(base);
  let path = pathname || "/";
  if (base) {
    if (path === base) {
      path = "/";
    } else if (path.startsWith(`${base}/`)) {
      path = path.slice(base.length);
    }
  }
  let normalized = normalizePath(path).toLowerCase();
  if (normalized.endsWith("/index.html")) {
    normalized = "/";
  }
  // Root → default tab
  if (normalized === "/") {
    return "home";
  }
  // Exact match first
  const exact = pathToTab.get(normalized);
  if (exact) {
    return exact;
  }
  // Prefix match for nested routes (e.g. /directory/entity-123 → directory)
  for (const [tabPath, tab] of pathToTab.entries()) {
    if (normalized.startsWith(tabPath + "/")) {
      return tab;
    }
  }
  return null;
}

export function inferBasePathFromPathname(pathname: string): string {
  let normalized = normalizePath(pathname);
  if (normalized.endsWith("/index.html")) {
    normalized = normalizePath(normalized.slice(0, -"/index.html".length));
  }
  if (normalized === "/") {
    return "";
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    return "";
  }
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i]?.toLowerCase() === "app" && segments[i + 1]) {
      return `/${segments.slice(0, i + 2).join("/")}`;
    }
  }
  // Check if any tail portion of the path matches a known tab path
  for (let i = 0; i < segments.length; i++) {
    const candidate = `/${segments.slice(i).join("/")}`.toLowerCase();
    if (PATH_TO_TAB.has(candidate)) {
      const prefix = segments.slice(0, i);
      return prefix.length ? `/${prefix.join("/")}` : "";
    }
    // Also check for prefix matches (e.g. /system/overview → known)
    for (const tabPath of PATH_TO_TAB.keys()) {
      if (candidate === tabPath || candidate.startsWith(tabPath + "/")) {
        const prefix = segments.slice(0, i);
        return prefix.length ? `/${prefix.join("/")}` : "";
      }
    }
  }
  return `/${segments.join("/")}`;
}

// ─── Tab display metadata ────────────────────────────────────────────────

const TAB_DISPLAY = {
  home: {
    icon: "barChart",
    title: "Home",
    subtitle: "Operator inbox for issues, merges, failures, and review work.",
  },
  console: {
    icon: "terminal",
    title: "Console",
    subtitle: "Conversation-first operator workspace with lower-level runtime context.",
  },
  identity: {
    icon: "users",
    title: "Identity",
    subtitle: "Entities, contacts, channels, groups, policies, and merge review.",
  },
  agents: {
    icon: "bot",
    title: "Agents",
    subtitle: "Agents, prompts, workspaces, files, config, and tool permissions.",
  },
  operations: {
    icon: "fileText",
    title: "Operations",
    subtitle: "Queue, runs, jobs, DAGs, and schedules in one execution domain.",
  },
  memory: {
    icon: "brain",
    title: "Memory",
    subtitle: "Observations, facts, models, review, and source lineage.",
  },
  integrations: {
    icon: "plug",
    title: "Integrations",
    subtitle: "Integrations, connections, credentials, and installed app surfaces.",
  },
  system: {
    icon: "settings",
    title: "System",
    subtitle: "Runtime health, sessions, logs, debug, access, and config.",
  },
} as const satisfies Record<Tab, { icon: IconName; title: string; subtitle: string }>;

function displayForTab(tab: Tab) {
  return typeof tab === "string" && Object.hasOwn(TAB_DISPLAY, tab) ? TAB_DISPLAY[tab] : undefined;
}

export function iconForTab(tab: Tab): IconName {
  return displayForTab(tab)?.icon ?? "folder";
}

export function titleForTab(tab: Tab) {
  return displayForTab(tab)?.title ?? "Control";
}

export function subtitleForTab(tab: Tab) {
  return displayForTab(tab)?.subtitle ?? "";
}
