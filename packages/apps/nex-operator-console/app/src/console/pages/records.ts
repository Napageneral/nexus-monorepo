import { html, nothing } from "lit";
import { activateTableRow, numeric, renderConsoleTable, renderId, renderCode } from "../components/table.ts";
import type { TemplateResult } from "lit";
import { renderPlatformIcon } from "../components/platform-icons.ts";
import { renderSubTabs } from "../navigation.js";

// ─── Types ──────────────────────────────────────────────────────────

export type RecordsSubTab = "browse" | "channels" | "search";

export type RecordsPageProps = {
  subTab: RecordsSubTab;
  onSubTabChange: (tab: string) => void;
  // Browse
  records: Array<{
    id: string;
    platform: string;
    channel: string;
    recordId: string;
    type: string;
    preview: string;
    payload?: unknown;
    timestamp: number;
  }>;
  recordsLoading: boolean;
  recordsOffset: number;
  recordsLimit: number;
  recordsHasMore: boolean;
  platformFilter: string;
  onPlatformFilterChange: (platform: string) => void;
  onRecordsPage: (offset: number) => void;
  expandedRecordId: string | null;
  onRecordExpand: (id: string | null) => void;
  // Channels
  channels: Array<{
    id: string;
    platform: string;
    connectionId: string;
    container: string;
    thread: string;
    createdAt: number;
  }>;
  channelsLoading: boolean;
  onChannelSelect: (channelId: string) => void;
  // Search
  searchQuery: string;
  searchType: string;
  searchResults: Array<Omit<RecordsPageProps["records"][number], "payload">> | null;
  searchLoading: boolean;
  onSearchQueryChange: (query: string) => void;
  onSearchTypeChange: (type: string) => void;
  onSearch: () => void;
  // General
  onRefresh: () => void;
};

// ─── Helpers ────────────────────────────────────────────────────────

function formatTimestamp(ts: number): string {
  if (!ts) return "--";
  const now = Date.now();
  const diff = now - ts;
  if (diff < 0) return "just now";
  if (diff < 60_000) return `${Math.max(1, Math.floor(diff / 1000))}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

const PLATFORMS = ["All", "imessage", "slack", "gmail", "github", "jira", "dispatch", "git"];

const selectStyle = `
  background: var(--console-bg-nav-pill, rgba(255,255,255,0.06));
  border: 1px solid var(--console-border, rgba(255,255,255,0.08));
  border-radius: 6px;
  color: var(--console-text, #e5e5e5);
  padding: 6px 10px;
  font-size: var(--console-text-sm, 13px);
  outline: none;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
`;

// ─── Reusable table renderer ────────────────────────────────────────

function renderNotice(message: string) {
  return html`
    <div style="padding: var(--console-space-8); text-align: center;">
      <span class="console-muted">${message}</span>
    </div>
  `;
}

// ─── Sub-tab bar ────────────────────────────────────────────────────

const SUB_TABS: { key: RecordsSubTab; label: string }[] = [
  { key: "browse", label: "Browse" },
  { key: "channels", label: "Channels" },
  { key: "search", label: "Search" },
];

// ─── Browse sub-tab ─────────────────────────────────────────────────

function renderHeader(title: string, subtitle: string, actions: TemplateResult | typeof nothing = nothing) {
  return html`
    <div class="console-page-header">
      <div class="console-page-header-row">
        <div>
          <h1 class="console-page-title">${title}</h1>
          <p class="console-page-subtitle">${subtitle}</p>
        </div>
        ${actions}
      </div>
    </div>
  `;
}

function renderRefresh(props: RecordsPageProps) {
  return html`<button class="console-btn console-btn--secondary" @click=${props.onRefresh}>Refresh</button>`;
}

function renderFilterBar(props: RecordsPageProps) {
  return html`
    <div style="display:flex; gap:8px; align-items:center; margin-bottom: var(--console-space-4); flex-wrap: wrap;">
      <select
        style="${selectStyle}"
        .value=${props.platformFilter}
        @change=${(e: Event) => props.onPlatformFilterChange((e.target as HTMLSelectElement).value)}
      >
        ${PLATFORMS.map((p) => html`<option value=${p === "All" ? "" : p} ?selected=${props.platformFilter === (p === "All" ? "" : p)}>${p === "All" ? "All Platforms" : p}</option>`)}
      </select>

      <div style="flex: 1;"></div>

      ${renderRefresh(props)}
    </div>
  `;
}

function renderExpandedPayload(payload: unknown) {
  let formatted: string;
  try {
    formatted = JSON.stringify(payload, null, 2);
  } catch {
    formatted = String(payload);
  }
  return html`
    <tr>
      <td colspan="6" class="console-table-detail">
        <div style="padding: var(--console-space-4); background: var(--console-bg-nav-pill, rgba(255,255,255,0.03));">
          <div class="console-section-label" style="margin-bottom: var(--console-space-2);">Record Payload</div>
          <pre class="console-code-block">${formatted}</pre>
        </div>
      </td>
    </tr>
  `;
}

function renderPagination(props: RecordsPageProps) {
  const start = props.recordsOffset + 1;
  const end = props.recordsOffset + props.records.length;
  const hasPrev = props.recordsOffset > 0;
  const hasNext = props.recordsHasMore;

  return html`
    <div style="display:flex; justify-content:space-between; align-items:center; padding: var(--console-space-3) 0;">
      <span class="console-muted" style="font-size: var(--console-text-xs);">
        Showing ${start}\u2013${end}${props.recordsHasMore ? "+" : ""}
      </span>
      <div style="display:flex; gap:8px;">
        <button
          class="console-btn console-btn--secondary"
          ?disabled=${!hasPrev}
          @click=${() => props.onRecordsPage(Math.max(0, props.recordsOffset - props.recordsLimit))}
        >Prev</button>
        <button
          class="console-btn console-btn--secondary"
          ?disabled=${!hasNext}
          @click=${() => props.onRecordsPage(props.recordsOffset + props.recordsLimit)}
        >Next</button>
      </div>
    </div>
  `;
}

function renderBrowseTab(props: RecordsPageProps) {
  const rows: TemplateResult[] = [];
  for (const rec of props.records) {
    const isExpanded = props.expandedRecordId === rec.id;
    rows.push(html`
      <tr
        tabindex=${rec.payload == null ? nothing : "0"}
        aria-expanded=${rec.payload == null ? nothing : String(isExpanded)}
        @keydown=${rec.payload == null ? nothing : activateTableRow}
        class=${rec.payload == null ? "" : "console-table-row--interactive" + (isExpanded ? " console-table-row--selected" : "")}
        @click=${rec.payload == null ? nothing : () => props.onRecordExpand(isExpanded ? null : rec.id)}
      >
        <td class="console-cell-num" data-align="right">${formatTimestamp(rec.timestamp)}</td>
        <td>
          <div style="display:flex; align-items:center; gap:6px;">
            ${renderPlatformIcon(rec.platform, 18)}
            <span>${rec.platform}</span>
          </div>
        </td>
        <td class="console-cell-code">${renderCode(rec.channel)}</td>
        <td class="console-cell-id">${renderId(rec.recordId)}</td>
        <td class="console-cell-code">${renderCode(rec.type)}</td>
        <td class="console-cell-prose">${rec.preview || "—"}</td>
      </tr>
    `);
    if (isExpanded && rec.payload != null) {
      rows.push(renderExpandedPayload(rec.payload));
    }
  }

  return html`
    ${renderHeader("Records", "Canonical persisted external data \u2014 every observation from adapters and connectors.")}

    ${renderFilterBar(props)}

    ${renderConsoleTable({
      headers: [numeric("Time"), "Platform", "Channel", "Record ID", "Type", "Preview"],
      rows,
      empty: "No records ingested yet. Records appear here when your connectors observe external data.",
      loading: props.recordsLoading,
    })}

    ${!props.recordsLoading && props.records.length > 0 ? renderPagination(props) : nothing}
  `;
}

// ─── Channels sub-tab ───────────────────────────────────────────────

function renderChannelsTab(props: RecordsPageProps) {
  const rows = props.channels.map(
    (ch) => html`
      <tr tabindex="0" @keydown=${activateTableRow} class="console-table-row--interactive" @click=${() => props.onChannelSelect(ch.id)}>
        <td class="console-cell-id">${renderId(ch.id)}</td>
        <td>
          <div style="display:flex; align-items:center; gap:6px;">
            ${renderPlatformIcon(ch.platform, 18)}
            <span>${ch.platform}</span>
          </div>
        </td>
        <td class="console-cell-id">${renderId(ch.connectionId)}</td>
        <td class="console-cell-code">${renderCode(ch.container)}</td>
        <td class="console-cell-code">${renderCode(ch.thread)}</td>
        <td class="console-cell-num" data-align="right">${formatTimestamp(ch.createdAt)}</td>
      </tr>
    `,
  );

  return html`
    ${renderHeader("Channels", "Distinct channels observed from record ingestion.", renderRefresh(props))}

    ${renderConsoleTable({
      headers: ["Channel ID", "Platform", "Connection", "Container", "Thread", numeric("Created")],
      rows,
      empty: "No channels observed yet.",
      loading: props.channelsLoading,
    })}
  `;
}

// ─── Search sub-tab ─────────────────────────────────────────────────

function renderSearchTab(props: RecordsPageProps) {
  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") props.onSearch();
  };

  const hasSearched = props.searchResults !== null;
  const hasResults = hasSearched && props.searchResults!.length > 0;

  return html`
    ${renderHeader("Search", "Full-text search across all ingested records.")}

    <div style="display:flex; gap:8px; align-items:center; margin-bottom: var(--console-space-4); flex-wrap: wrap;">
      <div class="console-search-wrap" style="flex: 1; min-width: 240px;">
        <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input
          class="console-search-input"
          type="text"
          placeholder="Search records by keyword, phrase, or record ID\u2026"
          .value=${props.searchQuery}
          @input=${(e: Event) => props.onSearchQueryChange((e.target as HTMLInputElement).value)}
          @keydown=${handleKeyDown}
        />
      </div>

      <select
        style="${selectStyle}"
        .value=${props.searchType}
        @change=${(e: Event) => props.onSearchTypeChange((e.target as HTMLSelectElement).value)}
      >
        ${PLATFORMS.map((t) => html`<option value=${t === "All" ? "" : t} ?selected=${props.searchType === (t === "All" ? "" : t)}>${t === "All" ? "All platforms" : t}</option>`)}
      </select>

      <button
        class="console-btn console-btn--primary"
        ?disabled=${props.searchLoading || !props.searchQuery.trim()}
        @click=${props.onSearch}
      >${props.searchLoading ? "Searching\u2026" : "Search"}</button>
    </div>

    ${props.searchLoading
      ? renderNotice("Searching\u2026")
      : !hasSearched
        ? renderNotice("Search across all ingested records. Use keywords, phrases, or record IDs.")
        : !hasResults
          ? renderNotice("No records match your search.")
          : html`
              <div style="display: flex; flex-direction: column; gap: var(--console-space-3);">
                ${props.searchResults!.map((r) => html`
                  <div class="console-card console-card--interactive">
                    <div style="display:flex; align-items:center; gap:8px; margin-bottom: var(--console-space-2);">
                      ${renderPlatformIcon(r.platform, 18)}
                      <span class="console-muted" style="font-size: var(--console-text-xs);">${r.channel}</span>
                      <span class="console-faint" style="font-size: var(--console-text-2xs);">\u00b7</span>
                      <span class="console-faint" style="font-size: var(--console-text-2xs);">${formatTimestamp(r.timestamp)}</span>
                      <span style="margin-left: auto;" class="console-badge console-badge--neutral">${r.type}</span>
                    </div>
                    <div style="font-size: var(--console-text-sm); line-height: 1.5; margin-bottom: var(--console-space-2);">
                      ${r.preview}
                    </div>
                    <div style="display:flex; align-items:center; gap:8px;">
                      <span class="console-muted">${renderId(r.recordId)}</span>
                    </div>
                  </div>
                `)}
              </div>
            `
    }
  `;
}

// ─── Main render ────────────────────────────────────────────────────

export function renderRecordsPage(props: RecordsPageProps) {
  return html`
    ${renderSubTabs(SUB_TABS, props.subTab, props.onSubTabChange)}
    <div style="padding: var(--console-space-4) 0;">
      ${props.subTab === "browse" ? renderBrowseTab(props) : nothing}
      ${props.subTab === "channels" ? renderChannelsTab(props) : nothing}
      ${props.subTab === "search" ? renderSearchTab(props) : nothing}
    </div>
  `;
}
