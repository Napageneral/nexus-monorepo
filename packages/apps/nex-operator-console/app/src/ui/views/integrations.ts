import { html, nothing } from "lit";
import {
  liveSyncLabel,
  selectionKey,
  type SetupMethod,
  type AdapterAuthField,
  type AdapterConnectionEntry,
} from "../controllers/integrations.ts";

export type IntegrationsProps = {
  connected: boolean;
  loading: boolean;
  busyAdapter: string | null;
  busyAction: string | null;
  error: string | null;
  message: string | null;
  adapters: AdapterConnectionEntry[];
  selectedAdapter: string;
  sessionId: string;
  payloadText: string;
  pendingFields: AdapterAuthField[];
  instructions: string | null;
  onRefresh: () => void;
  onSelectAdapter: (adapter: string) => void;
  onPayloadChange: (payloadText: string) => void;
  onOAuthStart: (setup: SetupMethod) => void;
  onCustomStart: (setup: SetupMethod) => void;
  onCustomSubmit: (adapter: string) => void;
  onCustomStatus: (adapter: string) => void;
  onCustomCancel: (adapter: string) => void;
  onTest: (adapter: string) => void;
  onBackfill: (adapter: string) => void;
  onLivesyncToggle: (adapter: string, enabled: boolean) => void;
  onDisconnect: (adapter: string) => void;
};

type AdapterAuthMethodType = "oauth2" | "api_key" | "file_upload" | "custom_flow";

// ─── Helpers ────────────────────────────────────────────────────────────

function statusClass(status: AdapterConnectionEntry["status"]): string {
  if (status === "connected") {
    return "ok";
  }
  if (status === "disconnected") {
    return "";
  }
  return "danger";
}

function authMethodTypes(entry: AdapterConnectionEntry | null): Set<AdapterAuthMethodType> {
  const methods = entry?.auth?.methods;
  if (!Array.isArray(methods)) {
    return new Set();
  }
  const out = new Set<AdapterAuthMethodType>();
  for (const method of methods) {
    if (
      method?.type === "oauth2" ||
      method?.type === "api_key" ||
      method?.type === "file_upload" ||
      method?.type === "custom_flow"
    ) {
      out.add(method.type);
    }
  }
  return out;
}

function methodChipLabel(type: AdapterAuthMethodType): string {
  if (type === "oauth2") {
    return "OAuth";
  }
  if (type === "custom_flow") {
    return "Custom Setup";
  }
  if (type === "api_key") {
    return "API Key";
  }
  return "File Upload";
}

const BUSY_LABELS = new Map([
  ["oauth_start", "Starting OAuth…"],
  ["custom_start", "Starting setup…"],
  ["custom_submit", "Submitting…"],
  ["custom_status", "Checking…"],
  ["custom_cancel", "Cancelling…"],
  ["test", "Testing…"],
  ["backfill", "Backfilling…"],
  ["livesync_on", "Enabling livesync…"],
  ["livesync_off", "Disabling livesync…"],
  ["disconnect", "Disconnecting…"],
]);

function busyLabel(action: string): string {
  return BUSY_LABELS.get(action) ?? "Working…";
}

function renderPendingField(field: AdapterAuthField) {
  const optional = field.required ? "" : " (optional)";
  return html`
    <div class="connect-field">
      <div class="connect-field__name">${field.label}${optional}</div>
      <div class="connect-field__meta">
        <span class="mono">${field.name}</span>
        <span class="muted">· ${field.type}</span>
      </div>
    </div>
  `;
}

// ─── Main render ────────────────────────────────────────────────────────

export function renderIntegrations(props: IntegrationsProps) {
  const selected = props.adapters.find((entry) => selectionKey(entry) === props.selectedAdapter) ?? null;

  return html`
    <!-- Adapter selector grid -->
    <section class="card">
      <div class="row" style="justify-content: space-between; align-items: center;">
        <div>
          <div class="card-title">Select a connection</div>
          <div class="card-sub">Choose an account to manage setup and sync.</div>
        </div>
        <button class="btn btn--sm" ?disabled=${props.loading || !!props.busyAdapter || !props.connected} @click=${props.onRefresh}>
          ${props.loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      ${
        !props.connected
          ? html`
              <div class="callout danger" style="margin-top: 12px">Runtime is disconnected.</div>
            `
          : nothing
      }
      ${props.error ? html`<div class="callout danger" style="margin-top: 12px;">${props.error}</div>` : nothing}
      ${props.message ? html`<div class="callout" style="margin-top: 12px;">${props.message}</div>` : nothing}

      ${
        props.adapters.length === 0
          ? html`
              <div class="muted" style="margin-top: 14px">No adapters registered in this runtime.</div>
            `
          : html`
              <div class="connect-adapter-grid" style="margin-top: 14px;">
                ${props.adapters.map((entry) => {
                  const isSelected = props.selectedAdapter === selectionKey(entry);
                  const rowMethods = authMethodTypes(entry);
                  const borderClass =
                    entry.status === "connected"
                      ? "adapter-card--connected"
                      : entry.status === "error" || entry.status === "expired"
                        ? "adapter-card--error"
                        : "adapter-card--disconnected";
                  return html`
                    <button type="button" aria-pressed=${isSelected} ?disabled=${!!props.busyAdapter}
                      style="text-align: left; color: inherit; font: inherit; overflow-wrap: anywhere;"
                      class="card connect-adapter-card ${borderClass} ${isSelected ? "connect-adapter-card--selected" : ""}"
                      @click=${() => props.onSelectAdapter(selectionKey(entry))}
                    >
                      <div class="row" style="justify-content: space-between; align-items: center;">
                        <div class="connect-adapter-card__name">${entry.name}</div>
                        <span class="pill pill--sm ${statusClass(entry.status)}">${entry.status}</span>
                      </div>
                      <div class="connect-adapter-card__meta">
                        <span class="mono">${entry.adapter}</span>
                        ${entry.account ? html`<span class="muted">· ${entry.account}</span>` : nothing}
                        ${entry.connectionId ? html`<div class="mono">${entry.connectionId}</div>` : nothing}
                      </div>
                      <div class="chip-row" style="margin-top: 6px;">
                        ${Array.from(rowMethods).map((type) => html`<span class="chip">${methodChipLabel(type)}</span>`)}
                      </div>
                      ${entry.error ? html`<div class="muted" style="margin-top: 6px; font-size: 12px; color: var(--danger);">${entry.error}</div>` : nothing}
                    </button>
                  `;
                })}
              </div>
            `
      }
    </section>

    <!-- Selected adapter actions -->
    ${selected ? renderSelectedAdapter(props, selected) : nothing}
  `;
}

// ─── Selected adapter detail ────────────────────────────────────────────

function renderSelectedAdapter(props: IntegrationsProps, selected: AdapterConnectionEntry) {
  const methods = (selected.auth?.methods ?? []).filter((method) =>
    method.id?.trim() && (method.type === "oauth2" || method.type === "custom_flow"),
  );
  const isBusy = !!props.busyAdapter || props.loading || !props.connected;
  const currentBusyLabel = props.busyAdapter === selected.adapter ? busyLabel(props.busyAction ?? "") : null;
  const configured = selected.live_sync?.configured;

  return html`
    <section class="card" style="margin-top: 12px;">
      <div class="row" style="justify-content: space-between; align-items: flex-start;">
        <div>
          <div class="card-title">${selected.name}</div>
          <div class="card-sub mono">${selected.account ?? selected.adapter}</div>
          <div class="card-sub">
            Auth method · ${selected.authMethodId ?? "None"} · Last sync ·
            ${selected.lastSync == null ? "Never" : new Date(selected.lastSync).toLocaleString()}
          </div>
        </div>
        ${currentBusyLabel ? html`<span class="pill">${currentBusyLabel}</span>` : nothing}
      </div>

      <!-- Setup guide (prominent) -->
      ${
        selected.auth?.setupGuide
          ? html`
              <div class="callout" style="margin-top: 12px;">
                ${selected.auth.setupGuide}
              </div>
            `
          : nothing
      }

      <div class="form-grid" style="margin-top: 12px;">
        <label class="field">
          <span>Connection ID</span>
          <input .value=${selected.connectionId} readonly />
        </label>
        <label class="field">
          <span>Live sync</span>
          <input .value=${liveSyncLabel(selected.live_sync)} title=${selected.live_sync?.state ?? "Unknown"} readonly />
        </label>
      </div>

      <!-- Instructions from setup flow -->
      ${
        props.instructions
          ? html`<div class="callout" style="margin-top: 12px; border-color: var(--accent);">${props.instructions}</div>`
          : nothing
      }

      <!-- Pending fields -->
      ${
        props.pendingFields.length > 0
          ? html`
              <div style="margin-top: 12px;">
                <div class="card-title" style="font-size: 13px;">Required Fields</div>
                <div class="connect-fields-list" style="margin-top: 8px;">
                  ${props.pendingFields.map((field) => renderPendingField(field))}
                </div>
              </div>
            `
          : nothing
      }

      <!-- Primary actions -->
      <div class="connect-actions" style="margin-top: 14px;">
        <div class="connect-actions__primary">
          ${methods.map((method) => {
            const start = method.type === "oauth2" ? props.onOAuthStart : props.onCustomStart;
            return html`
              <button class="btn primary" ?disabled=${isBusy || !!props.sessionId}
                @click=${() => start({ adapter: selected.adapter, authMethodId: method.id })}>
                ${method.type === "oauth2" ? "Start OAuth" : "Start setup"} · ${method.label || method.id}
              </button>
            `;
          })}
          ${props.sessionId ? html`
            <button class="btn" ?disabled=${isBusy} @click=${() => props.onCustomSubmit(selected.adapter)}>Submit</button>
            <button class="btn" ?disabled=${isBusy} @click=${() => props.onCustomStatus(selected.adapter)}>Check status</button>
          ` : nothing}
        </div>
        <div class="connect-actions__secondary">
          <button class="btn btn--sm" ?disabled=${isBusy || !selected.connectionId} @click=${() => props.onTest(selected.adapter)}>
            Test connection
          </button>
          <button class="btn btn--sm" ?disabled=${isBusy || !selected.connectionId} @click=${() => props.onBackfill(selected.adapter)}>
            Backfill now
          </button>
          <button
            class="btn btn--sm"
            ?disabled=${isBusy || !selected.connectionId || configured == null}
            @click=${() => props.onLivesyncToggle(selected.adapter, !configured)}
          >
            ${configured ? "Disable live sync" : "Enable live sync"}
          </button>
          ${
            props.sessionId
              ? html`
                  <button class="btn btn--sm danger" ?disabled=${isBusy} @click=${() => props.onCustomCancel(selected.adapter)}>
                    Cancel Setup
                  </button>
                `
              : nothing
          }
          <button class="btn btn--sm danger" ?disabled=${isBusy || !selected.connectionId} @click=${() => props.onDisconnect(selected.adapter)}>
            Disconnect
          </button>
        </div>
      </div>

      <!-- Advanced: Session ID + JSON payload (collapsed by default) -->
      <details class="connect-advanced" style="margin-top: 14px;">
        <summary class="connect-advanced__toggle">Advanced</summary>
        <div class="connect-advanced__content">
          ${
            props.sessionId
              ? html`
                  <div class="form-grid" style="margin-top: 10px;">
                    <label class="field">
                      <span>Setup Session ID</span>
                      <input .value=${props.sessionId} readonly />
                    </label>
                  </div>
                `
              : nothing
          }
          <label class="field" style="margin-top: 10px;">
            <span>Setup Payload (JSON)</span>
            <textarea
              rows="6"
              .value=${props.payloadText}
              @input=${(event: Event) => props.onPayloadChange((event.target as HTMLTextAreaElement).value)}
            ></textarea>
          </label>
        </div>
      </details>
    </section>
  `;
}
