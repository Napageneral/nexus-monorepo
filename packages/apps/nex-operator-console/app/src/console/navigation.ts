import { icons, type IconName } from "../ui/icons.js";
import { html } from "lit";
// ─── Console tab definitions ─────────────────────────────────────────

export type ConsoleTab =
  | "connectors"
  | "agents"
  | "monitor"
  | "jobs"
  | "records"
  | "identity"
  | "memory";

export type ConsoleSubRoute =
  | { kind: "tab"; tab: ConsoleTab }
  | { kind: "agent-detail"; agentId: string }
  | { kind: "agent-create" }
;

export const CONSOLE_TABS: ConsoleTab[] = ["connectors", "agents", "monitor", "jobs", "records", "identity", "memory"];

export const CONSOLE_PRIMARY_TABS: ConsoleTab[] = ["connectors", "agents", "monitor", "jobs", "records"];
export const CONSOLE_SECONDARY_TABS: ConsoleTab[] = ["identity", "memory"];

function hasIcon(name: string): name is IconName {
  return Object.hasOwn(icons, name);
}

const recordsIcon = "database";
const TAB_DISPLAY: Record<ConsoleTab, { icon: IconName; title: string }> = {
  connectors: { icon: "plug", title: "Connectors" },
  agents: { icon: "bot", title: "Agents" },
  monitor: { icon: "scrollText", title: "Monitor" },
  jobs: { icon: "fileText", title: "Jobs" },
  records: { icon: hasIcon(recordsIcon) ? recordsIcon : "folder", title: "Records" },
  identity: { icon: "users", title: "Identity" },
  memory: { icon: "brain", title: "Memory" },
};

function displayForTab(tab: ConsoleTab) {
  return typeof tab === "string" && Object.hasOwn(TAB_DISPLAY, tab) ? TAB_DISPLAY[tab] : undefined;
}

export function consoleIconForTab(tab: ConsoleTab): IconName {
  return displayForTab(tab)?.icon ?? "folder";
}

export function consoleTitleForTab(tab: ConsoleTab): string {
  return displayForTab(tab)?.title ?? tab;
}

// Map legacy tabs into the canonical console tabs
export function consoleTabFromLegacy(legacyTab: string): ConsoleTab {
  switch (legacyTab) {
    case "home":
    case "integrations":
    case "apps":
      return "connectors";
    case "agents":
      return "agents";
    case "operations":
      return "jobs";
    case "system":
    case "console":
      return "monitor";
    case "identity":
      return "identity";
    case "memory":
      return "memory";
    default:
      return "connectors";
  }
}

export function renderSubTabs<T extends string>(
  tabs: ReadonlyArray<{ key: T; label: string }>,
  active: T,
  onChange: (tab: T) => void,
) {
  return html`
    <div class="console-detail-tabs">
      ${tabs.map(
        (tab) => html`
          <button
            class="console-detail-tab ${active === tab.key ? "console-detail-tab--active" : ""}"
            @click=${() => onChange(tab.key)}
          >${tab.label}</button>
        `,
      )}
    </div>
  `;
}
