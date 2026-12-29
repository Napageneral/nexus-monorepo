import { html, nothing } from "lit";
import { numeric, renderConsoleTable, renderId, renderCode } from "../components/table.ts";
import { icons } from "../../ui/icons.ts";

// ─── Types ────────────────────────────────────────────────────────────

export type JobsSubTab = "overview" | "definitions" | "queue" | "runs" | "schedules";

export type JobsPageProps = {
  subTab: JobsSubTab;
  onSubTabChange: (tab: string) => void;
  // Job definitions
  definitions: Array<{ id: string; name: string; description: string; createdAt?: number }>;
  definitionsLoading: boolean;
  // Queue
  queueItems: Array<{
    id: string;
    jobId: string;
    state: string;
    priority: number;
    queuedAt: number;
    leasedUntil?: number;
    attempts: number;
  }>;
  queueLoading: boolean;
  queueFilter: string;
  onQueueFilterChange: (filter: string) => void;
  // Runs
  runs: Array<{
    id: string;
    jobId: string;
    trigger: string;
    status: string;
    startedAt: number;
    durationMs?: number;
    output?: string;
  }>;
  runsLoading: boolean;
  // Schedules
  schedules: Array<{
    id: string;
    name: string;
    jobId: string;
    cron: string;
    nextRunAt?: number;
    lastRunAt?: number;
    enabled: boolean;
  }>;
  schedulesLoading: boolean;
  onScheduleToggle: (id: string, enabled: boolean) => void;
  onScheduleRun: (id: string) => void;
  onScheduleRemove: (id: string) => void;
  onNewSchedule: () => void;
  // General
  onRefresh: () => void;
};

// ─── Helpers ──────────────────────────────────────────────────────────

function fmtTimestamp(ms: number | undefined | null): string {
  if (ms == null) return "—";
  return new Date(ms).toLocaleString();
}

function fmtDuration(ms: number | undefined | null): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = s / 60;
  if (m < 60) return `${m.toFixed(1)}m`;
  const h = m / 60;
  return `${h.toFixed(1)}h`;
}

// ─── Status badges ────────────────────────────────────────────────────

function renderQueueStateBadge(state: string) {
  const cls =
    state === "leased" ? "console-badge--info"
    : state === "delayed" ? "console-badge--warning"
    : state === "dead_lettered" ? "console-badge--danger"
    : "console-badge--neutral";
  return html`<span class="console-badge ${cls}">${state.replace("_", " ")}</span>`;
}

function renderRunStatusBadge(status: string) {
  const cls =
    status === "success" ? "console-badge--success"
    : status === "failed" ? "console-badge--danger"
    : status === "cancelled" ? "console-badge--neutral"
    : status === "running" ? "console-badge--info"
    : "console-badge--neutral";
  return html`<span class="console-badge ${cls}">${status}</span>`;
}

function renderTriggerLabel(trigger: string) {
  return html`<span class="console-badge console-badge--neutral">${trigger}</span>`;
}

// ─── Tab bar ──────────────────────────────────────────────────────────

function renderSubTabs(active: JobsSubTab, onChange: (tab: string) => void) {
  const tabs: { key: JobsSubTab; label: string }[] = [
    { key: "overview", label: "Overview" },
    { key: "definitions", label: "Definitions" },
    { key: "queue", label: "Queue" },
    { key: "runs", label: "Runs" },
    { key: "schedules", label: "Schedules" },
  ];
  return html`
    <div class="console-detail-tabs">
      ${tabs.map(
        (t) => html`
          <button
            class="console-detail-tab ${active === t.key ? "console-detail-tab--active" : ""}"
            @click=${() => onChange(t.key)}
          >${t.label}</button>
        `,
      )}
    </div>
  `;
}

// ─── Overview sub-tab ─────────────────────────────────────────────────

function renderOverview(props: JobsPageProps) {
  const activeSchedules = props.schedules.filter((s) => s.enabled).length;
  const queueDepth = props.queueItems.length;
  const now = Date.now();
  const runs24h = props.runs.filter((r) => now - r.startedAt < 86_400_000).length;
  const recentRuns = props.runs
    .toSorted((a, b) => b.startedAt - a.startedAt)
    .slice(0, 10);
  const upcomingSchedules = props.schedules
    .filter((s) => s.enabled && s.nextRunAt != null)
    .toSorted((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
    .slice(0, 5);

  return html`
    <!-- Stat cards -->
    <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: var(--console-space-4); margin-bottom: var(--console-space-6);">
      <div class="console-card" style="text-align: center; padding: var(--console-space-5);">
        <div class="console-muted" style="font-size: var(--console-text-xs); margin-bottom: var(--console-space-2);">Job Definitions</div>
        <div style="font-family: var(--console-font-mono); font-size: var(--console-text-2xl); font-weight: 600;">${props.definitions.length}</div>
      </div>
      <div class="console-card" style="text-align: center; padding: var(--console-space-5);">
        <div class="console-muted" style="font-size: var(--console-text-xs); margin-bottom: var(--console-space-2);">Active Schedules</div>
        <div style="font-family: var(--console-font-mono); font-size: var(--console-text-2xl); font-weight: 600;">${activeSchedules}</div>
      </div>
      <div class="console-card" style="text-align: center; padding: var(--console-space-5);">
        <div class="console-muted" style="font-size: var(--console-text-xs); margin-bottom: var(--console-space-2);">Queue Depth</div>
        <div style="font-family: var(--console-font-mono); font-size: var(--console-text-2xl); font-weight: 600;">${queueDepth}</div>
      </div>
      <div class="console-card" style="text-align: center; padding: var(--console-space-5);">
        <div class="console-muted" style="font-size: var(--console-text-xs); margin-bottom: var(--console-space-2);">Runs (24h)</div>
        <div style="font-family: var(--console-font-mono); font-size: var(--console-text-2xl); font-weight: 600;">${runs24h}</div>
      </div>
    </div>

    <!-- Recent Runs -->
    <div class="console-section-label" style="margin-bottom: var(--console-space-3);">Recent Runs</div>
    ${renderConsoleTable({
      headers: ["ID", "Job", "Status", "Trigger", numeric("Started"), numeric("Duration")],
      empty: "No recent runs.",
      rows: recentRuns.map(
        (r) => html`
          <tr>
            <td class="console-cell-id">${renderId(r.id)}</td>
            <td class="console-cell-code">${renderCode(r.jobId)}</td>
            <td class="console-cell-status">${renderRunStatusBadge(r.status)}</td>
            <td class="console-cell-status">${renderTriggerLabel(r.trigger)}</td>
            <td class="console-cell-num" data-align="right">${fmtTimestamp(r.startedAt)}</td>
            <td class="console-cell-num" data-align="right">${fmtDuration(r.durationMs)}</td>
          </tr>
        `,
      ),
    })}

    <!-- Active Schedules -->
    <div class="console-section-label" style="margin-bottom: var(--console-space-3);">Active Schedules</div>
    ${renderConsoleTable({
      headers: ["Name", "Job", "Cron", numeric("Next Run")],
      empty: "No active schedules.",
      rows: upcomingSchedules.map(
        (s) => html`
          <tr>
            <td>${s.name}</td>
            <td class="console-cell-code">${renderCode(s.jobId)}</td>
            <td class="console-cell-code">${renderCode(s.cron)}</td>
            <td class="console-cell-num" data-align="right">${fmtTimestamp(s.nextRunAt)}</td>
          </tr>
        `,
      ),
    })}
  `;
}

// ─── Definitions sub-tab ──────────────────────────────────────────────

function renderDefinitions(props: JobsPageProps) {
  const searchIcon = html`<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;

  return html`
    <div class="console-filter-bar" style="margin-bottom: var(--console-space-4);">
      <div class="console-search-wrap">
        ${searchIcon}
        <input class="console-search-input" type="text" placeholder="Search definitions..." />
      </div>
    </div>

    ${props.definitionsLoading
      ? html`<div class="console-muted" style="padding: var(--console-space-8); text-align: center;">Loading definitions...</div>`
      : props.definitions.length === 0
        ? html`
            <div class="console-card">
              <div class="console-empty">
                <div class="console-empty-icon">${icons.fileText}</div>
                <div class="console-empty-title">No job definitions yet</div>
                <div class="console-empty-description">Job definitions describe reusable units of work.</div>
              </div>
            </div>
          `
        : renderConsoleTable({
            headers: ["Name", "Description", numeric("Created"), "Actions"],
            rows: props.definitions.map(
              (d) => html`
                <tr>
                  <td>
                    <div class="console-strong">${d.name}</div>
                    <div class="console-muted">${renderId(d.id)}</div>
                  </td>
                  <td class="console-cell-prose">${d.description || "—"}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(d.createdAt)}</td>
                  <td>
                    <button class="console-btn console-btn--secondary console-btn--sm">View</button>
                  </td>
                </tr>
              `,
            ),
          })
    }
  `;
}

// ─── Queue sub-tab ────────────────────────────────────────────────────

function renderQueue(props: JobsPageProps) {
  const filters = ["all", "queued", "leased", "delayed", "dead_lettered"];
  const filtered =
    props.queueFilter === "all"
      ? props.queueItems
      : props.queueItems.filter((q) => q.state === props.queueFilter);

  return html`
    <div style="display: flex; gap: var(--console-space-2); margin-bottom: var(--console-space-4); flex-wrap: wrap;">
      ${filters.map(
        (f) => html`
          <button
            class="console-btn console-btn--sm ${props.queueFilter === f ? "console-btn--primary" : "console-btn--secondary"}"
            @click=${() => props.onQueueFilterChange(f)}
          >${f === "dead_lettered" ? "Dead-lettered" : f.charAt(0).toUpperCase() + f.slice(1)}</button>
        `,
      )}
    </div>

    ${props.queueLoading
      ? html`<div class="console-muted" style="padding: var(--console-space-8); text-align: center;">Loading queue...</div>`
      : filtered.length === 0
        ? html`
            <div class="console-card">
              <div class="console-empty">
                <div class="console-empty-icon">${icons.zap}</div>
                <div class="console-empty-title">Queue is empty</div>
                <div class="console-empty-description">Jobs enter the queue when triggered by schedules, events, or manual invocation.</div>
              </div>
            </div>
          `
        : renderConsoleTable({
            headers: ["ID", "Job", "State", numeric("Priority"), numeric("Queued At"), numeric("Leased Until"), numeric("Attempts")],
            rows: filtered.map(
              (q) => html`
                <tr>
                  <td class="console-cell-id">${renderId(q.id)}</td>
                  <td class="console-cell-code">${renderCode(q.jobId)}</td>
                  <td class="console-cell-status">${renderQueueStateBadge(q.state)}</td>
                  <td class="console-cell-num" data-align="right">${q.priority}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(q.queuedAt)}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(q.leasedUntil)}</td>
                  <td class="console-cell-num" data-align="right">${q.attempts}</td>
                </tr>
              `,
            ),
          })
    }
  `;
}

// ─── Runs sub-tab ─────────────────────────────────────────────────────

function renderRuns(props: JobsPageProps) {
  const searchIcon = html`<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;
  const sortedRuns = props.runs.toSorted((a, b) => b.startedAt - a.startedAt);

  return html`
    <div class="console-filter-bar" style="margin-bottom: var(--console-space-4);">
      <div class="console-search-wrap">
        ${searchIcon}
        <input class="console-search-input" type="text" placeholder="Search runs..." />
      </div>
    </div>

    ${props.runsLoading
      ? html`<div class="console-muted" style="padding: var(--console-space-8); text-align: center;">Loading runs...</div>`
      : sortedRuns.length === 0
        ? html`
            <div class="console-card">
              <div class="console-empty">
                <div class="console-empty-icon">${icons.barChart}</div>
                <div class="console-empty-title">No runs recorded yet</div>
                <div class="console-empty-description">Run history will appear here as jobs execute.</div>
              </div>
            </div>
          `
        : renderConsoleTable({
            headers: ["Run ID", "Job", "Trigger", "Status", numeric("Started"), numeric("Duration"), "Output"],
            rows: sortedRuns.map(
              (r) => html`
                <tr>
                  <td class="console-cell-id">${renderId(r.id)}</td>
                  <td class="console-cell-code">${renderCode(r.jobId)}</td>
                  <td class="console-cell-status">${renderTriggerLabel(r.trigger)}</td>
                  <td class="console-cell-status">${renderRunStatusBadge(r.status)}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(r.startedAt)}</td>
                  <td class="console-cell-num" data-align="right">${fmtDuration(r.durationMs)}</td>
                  <td class="console-cell-prose">${r.output || "—"}</td>
                </tr>
              `,
            ),
          })
    }
  `;
}

// ─── Schedules sub-tab ────────────────────────────────────────────────

function renderSchedules(props: JobsPageProps) {
  return html`
    <div class="console-row-between" style="margin-bottom: var(--console-space-4);">
      <div></div>
      <button class="console-btn console-btn--primary" @click=${props.onNewSchedule}>+ New Schedule</button>
    </div>

    ${props.schedulesLoading
      ? html`<div class="console-muted" style="padding: var(--console-space-8); text-align: center;">Loading schedules...</div>`
      : props.schedules.length === 0
        ? html`
            <div class="console-card">
              <div class="console-empty">
                <div class="console-empty-icon">
                  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                </div>
                <div class="console-empty-title">No schedules configured</div>
                <div class="console-empty-description">Schedules bind job definitions to cron-based time triggers.</div>
              </div>
            </div>
          `
        : renderConsoleTable({
            headers: ["Name", "Job", "Cron", numeric("Next Run"), numeric("Last Run"), "Enabled", "Actions"],
            rows: props.schedules.map(
              (s) => html`
                <tr>
                  <td class="console-strong">${s.name}</td>
                  <td class="console-cell-code">${renderCode(s.jobId)}</td>
                  <td class="console-cell-code">${renderCode(s.cron)}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(s.nextRunAt)}</td>
                  <td class="console-cell-num" data-align="right">${fmtTimestamp(s.lastRunAt)}</td>
                  <td>
                    <button
                      class="console-btn console-btn--sm ${s.enabled ? "console-btn--primary" : "console-btn--secondary"}"
                      @click=${() => props.onScheduleToggle(s.id, !s.enabled)}
                    >${s.enabled ? "On" : "Off"}</button>
                  </td>
                  <td>
                    <div class="console-row" style="gap: var(--console-space-1);">
                      <button class="console-btn console-btn--secondary console-btn--sm" @click=${() => props.onScheduleRun(s.id)}>Run Now</button>
                      <button class="console-btn console-btn--secondary console-btn--sm" @click=${() => props.onScheduleRemove(s.id)}>Delete</button>
                    </div>
                  </td>
                </tr>
              `,
            ),
          })
    }
  `;
}

// ─── Main render ──────────────────────────────────────────────────────

export function renderJobsPage(props: JobsPageProps) {
  return html`
    <div class="console-page-header">
      <div class="console-page-header-row">
        <div>
          <h1 class="console-page-title">Jobs</h1>
          <p class="console-page-subtitle">Unified durable work runtime — definitions, schedules, queue, and execution history.</p>
        </div>
        <div class="console-row">
          <button class="console-btn console-btn--secondary" @click=${props.onRefresh}>Refresh</button>
        </div>
      </div>
    </div>

    ${renderSubTabs(props.subTab, props.onSubTabChange)}

    <div style="margin-top: var(--console-space-5);">
      ${props.subTab === "overview" ? renderOverview(props)
        : props.subTab === "definitions" ? renderDefinitions(props)
        : props.subTab === "queue" ? renderQueue(props)
        : props.subTab === "runs" ? renderRuns(props)
        : props.subTab === "schedules" ? renderSchedules(props)
        : nothing
      }
    </div>
  `;
}
