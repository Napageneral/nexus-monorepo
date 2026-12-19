import { html, nothing } from "lit";
import { icons } from "../../ui/icons.ts";

// ─── Helpers ─────────────────────────────────────────────────────────

function stopPropagation(e: Event) {
  e.stopPropagation();
}

function renderCheckboxRow(
  eventId: string,
  label: string,
  description: string,
  checked: boolean,
  onToggle: (e: string) => void,
) {
  return html`
    <div class="console-card" style="padding: 10px 14px; margin-bottom: 6px; cursor: pointer;" @click=${() => onToggle(eventId)}>
      <div class="console-row" style="gap: 10px;">
        <div style="width: 18px; height: 18px; border-radius: 4px; border: 1.5px solid ${checked ? "var(--console-accent)" : "var(--console-border)"}; background: ${checked ? "var(--console-accent)" : "transparent"}; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
          ${checked ? html`<svg viewBox="0 0 24 24" style="width:12px;height:12px;stroke:#000;fill:none;stroke-width:3;"><polyline points="20 6 9 17 4 12"/></svg>` : nothing}
        </div>
        <div class="console-col" style="gap: 2px;">
          <span class="console-strong" style="font-size: var(--console-text-xs);">${label}</span>
          <span class="console-faint" style="font-size: var(--console-text-2xs);">${description}</span>
        </div>
      </div>
    </div>
  `;
}

// ─── 3. Schedule Templates Modal ────────────────────────────────────

export type ScheduleTemplatesModalProps = {
  onSelectTemplate: (id: string) => void;
  onStartFromScratch: () => void;
  onClose: () => void;
};

const SCHEDULE_TEMPLATES = [
  { id: "morning-inbox", icon: "messageSquare", title: "Morning inbox summary", schedule: "Every day at 8am" },
  { id: "weekly-email", icon: "fileText", title: "Weekly email digest", schedule: "Every Monday at 9am" },
  { id: "daily-summary", icon: "barChart", title: "Daily Summary", schedule: "Every day at 8pm" },
  { id: "hourly-monitor", icon: "monitor", title: "Hourly Monitor", schedule: "Every hour" },
  { id: "weekday-standup", icon: "users", title: "Weekday Standup", schedule: "Weekdays at 9am" },
  { id: "weekly-digest", icon: "scrollText", title: "Weekly Digest", schedule: "Every Monday at 9am" },
  { id: "nightly-cleanup", icon: "settings", title: "Nightly Cleanup", schedule: "Every day at midnight" },
  { id: "alert-check", icon: "zap", title: "Alert Check", schedule: "Every 15 min during business hours" },
] as const;

export function renderScheduleTemplatesModal(props: ScheduleTemplatesModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal console-modal--lg" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">New Schedule</div>
            <div class="console-modal-subtitle">Pick a template or start from scratch</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <div class="console-grid-2" style="gap: var(--console-space-2);">
            ${SCHEDULE_TEMPLATES.map((t) => html`
              <div class="console-card console-card--interactive" style="padding: var(--console-space-3); cursor: pointer;"
                @click=${() => props.onSelectTemplate(t.id)}>
                <div class="console-row" style="gap: var(--console-space-2); margin-bottom: 4px;">
                  <span style="width: 16px; height: 16px; flex-shrink: 0; stroke: currentColor; fill: none; stroke-width: 2; color: var(--console-accent);">
                    ${icons[t.icon as keyof typeof icons]}
                  </span>
                  <span class="console-strong" style="font-size: var(--console-text-sm);">${t.title}</span>
                </div>
                <div class="console-faint" style="font-size: var(--console-text-2xs); padding-left: 24px;">${t.schedule}</div>
              </div>
            `)}
          </div>
        </div>
        <div class="console-modal-footer" style="justify-content: center;">
          <button class="console-btn console-btn--ghost" @click=${props.onStartFromScratch}>Start from scratch</button>
        </div>
      </div>
    </div>
  `;
}

// ─── 4. Manage Tools Modal ──────────────────────────────────────────

export type ManageToolsModalProps = {
  connections: Array<{ name: string; adapter: string; enabled: boolean }>;
  onToggle: (adapter: string) => void;
  onSave: () => void;
  onClose: () => void;
};

export function renderManageToolsModal(props: ManageToolsModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal console-modal--lg" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">Manage Tools</div>
            <div class="console-modal-subtitle">Configure connections, custom tools, and MCP servers.</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <!-- Connections Section -->
          <div class="console-row-between" style="margin-bottom: var(--console-space-2);">
            <span class="console-section-label" style="margin: 0;">CONNECTIONS</span>
            <button class="console-btn console-btn--ghost console-btn--sm">Unselect all</button>
          </div>
          <div class="console-search-wrap" style="max-width: none; margin-bottom: var(--console-space-3);">
            <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input class="console-search-input" style="max-width: none; width: 100%;" placeholder="Search connections..." />
          </div>
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-5);">
            ${props.connections.map((conn) => html`
              <div class="console-card" style="padding: var(--console-space-2) var(--console-space-3);">
                <div class="console-row-between">
                  <div class="console-row" style="gap: var(--console-space-2);">
                    <div class="console-table-platform-icon">${icons.plug}</div>
                    <span class="console-strong" style="font-size: var(--console-text-sm);">${conn.name}</span>
                  </div>
                  <div class="console-toggle ${conn.enabled ? "console-toggle--on" : ""}"
                    @click=${() => props.onToggle(conn.adapter)}></div>
                </div>
              </div>
            `)}
          </div>

          <!-- Action Permissions Section -->
          <span class="console-section-label">ACTION PERMISSIONS</span>
          <div class="console-card" style="padding: var(--console-space-3); margin-top: var(--console-space-2);">
            <div class="console-row-between">
              <span class="console-muted" style="font-size: var(--console-text-xs);">Per-action controls coming soon</span>
              <svg viewBox="0 0 24 24" style="width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:2;"><path d="m6 9 6 6 6-6"/></svg>
            </div>
          </div>
        </div>
        <div class="console-modal-footer">
          <button class="console-btn console-btn--secondary" @click=${props.onClose}>Cancel</button>
          <button class="console-btn console-btn--primary" @click=${props.onSave}>Save</button>
        </div>
      </div>
    </div>
  `;
}

// ─── 5. Edit Guardrails Modal ───────────────────────────────────────

export type EditGuardrailsModalProps = {
  actionPolicy: string;
  budget: string;
  maxSteps: string;
  onPolicyChange: (p: string) => void;
  onBudgetChange: (b: string) => void;
  onMaxStepsChange: (m: string) => void;
  onSave: () => void;
  onClose: () => void;
};

const ACTION_POLICIES = [
  { id: "full", title: "Full access", desc: "Agent can read, write, and execute any available action." },
  { id: "read-write", title: "Read & write", desc: "Agent can read and write data but cannot execute destructive actions." },
  { id: "read-only", title: "Read only", desc: "Agent can only read data. No writes or side effects." },
] as const;

export function renderEditGuardrailsModal(props: EditGuardrailsModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">Edit Guardrails</div>
            <div class="console-modal-subtitle">Configure action policy, budget, and step limits.</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <!-- Action Policy -->
          <span class="console-section-label">ACTION POLICY</span>
          <div class="console-col" style="gap: var(--console-space-2); margin-top: var(--console-space-2); margin-bottom: var(--console-space-5);">
            ${ACTION_POLICIES.map((p) => html`
              <div class="console-selectable ${props.actionPolicy === p.id ? "console-selectable--active" : ""}"
                @click=${() => props.onPolicyChange(p.id)}>
                <div class="console-selectable-title">${p.title}</div>
                <div class="console-selectable-desc">${p.desc}</div>
              </div>
            `)}
          </div>

          <!-- Budget -->
          <span class="console-section-label">BUDGET / CONVERSATION</span>
          <div style="position: relative; margin-top: var(--console-space-2); margin-bottom: var(--console-space-4);">
            <span style="position: absolute; left: 14px; top: 50%; transform: translateY(-50%); color: var(--console-text-muted); font-size: var(--console-text-sm);">$</span>
            <input class="console-input" style="padding-left: 28px; width: 100%;"
              .value=${props.budget}
              @input=${(e: InputEvent) => props.onBudgetChange((e.target as HTMLInputElement).value)} />
          </div>

          <!-- Max Steps -->
          <span class="console-section-label">MAX STEPS</span>
          <input class="console-input" style="width: 100%; margin-top: var(--console-space-2);"
            .value=${props.maxSteps}
            @input=${(e: InputEvent) => props.onMaxStepsChange((e.target as HTMLInputElement).value)} />
        </div>
        <div class="console-modal-footer">
          <button class="console-btn console-btn--secondary" @click=${props.onClose}>Cancel</button>
          <button class="console-btn console-btn--primary" @click=${props.onSave}>Save</button>
        </div>
      </div>
    </div>
  `;
}

// ─── 6. Manage Memory Modal ─────────────────────────────────────────

export type ManageMemoryModalProps = {
  mode: "stateless" | "persistent";
  onModeChange: (m: string) => void;
  onSave: () => void;
  onClose: () => void;
};

export function renderManageMemoryModal(props: ManageMemoryModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">Manage Memory</div>
            <div class="console-modal-subtitle">Choose how the agent remembers conversations.</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <div class="console-grid-2" style="gap: var(--console-space-2);">
            <div class="console-selectable ${props.mode === "stateless" ? "console-selectable--active" : ""}"
              @click=${() => props.onModeChange("stateless")}>
              <div class="console-selectable-title">Stateless</div>
              <div class="console-selectable-desc">No memory between messages</div>
            </div>
            <div class="console-selectable ${props.mode === "persistent" ? "console-selectable--active" : ""}"
              @click=${() => props.onModeChange("persistent")}>
              <div class="console-selectable-title">Persistent</div>
              <div class="console-selectable-desc">Remembers across all conversations</div>
            </div>
          </div>
        </div>
        <div class="console-modal-footer">
          <button class="console-btn console-btn--secondary" @click=${props.onClose}>Cancel</button>
          <button class="console-btn console-btn--primary" @click=${props.onSave}>Save</button>
        </div>
      </div>
    </div>
  `;
}

// ─── 8. Edit Skill Modal ────────────────────────────────────────────

export type EditSkillModalProps = {
  name: string;
  description: string;
  content: string;
  onDescriptionChange: (d: string) => void;
  onContentChange: (c: string) => void;
  onSave: () => void;
  onClose: () => void;
};

export function renderEditSkillModal(props: EditSkillModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal console-modal--lg" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">Edit: ${props.name}</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-4);">
            <label class="console-label">Description</label>
            <input class="console-input" style="width: 100%;"
              .value=${props.description}
              @input=${(e: InputEvent) => props.onDescriptionChange((e.target as HTMLInputElement).value)} />
          </div>

          <div class="console-col" style="gap: 6px;">
            <label class="console-label">Skill content (Markdown)</label>
            <textarea class="console-textarea" rows="16"
              style="font-family: 'SF Mono', 'Fira Code', monospace; font-size: var(--console-text-xs); line-height: 1.6; resize: vertical;"
              .value=${props.content}
              @input=${(e: InputEvent) => props.onContentChange((e.target as HTMLTextAreaElement).value)}
            ></textarea>
          </div>
        </div>
        <div class="console-modal-footer">
          <button class="console-btn console-btn--secondary" @click=${props.onClose}>Cancel</button>
          <button class="console-btn console-btn--primary" @click=${props.onSave}>Save changes</button>
        </div>
      </div>
    </div>
  `;
}

// ─── 9. Create Webhook Modal ────────────────────────────────────────

export type CreateWebhookModalProps = {
  url: string;
  secret: string;
  description: string;
  active: boolean;
  selectedEvents: Set<string>;
  onUrlChange: (u: string) => void;
  onSecretChange: (s: string) => void;
  onDescriptionChange: (d: string) => void;
  onActiveToggle: () => void;
  onEventToggle: (e: string) => void;
  onCreate: () => void;
  onClose: () => void;
};

const WEBHOOK_EVENTS = [
  { id: "passthrough.executed", label: "passthrough.executed", desc: "Fired when a passthrough request completes" },
  { id: "connection.created", label: "connection.created", desc: "Fired when a new connection is established" },
  { id: "connection.updated", label: "connection.updated", desc: "Fired when a connection is modified" },
  { id: "connection_config.created", label: "connection_config.created", desc: "Fired when a connection config is created" },
  { id: "invoice.updated", label: "invoice.updated", desc: "Fired when an invoice is updated" },
  { id: "checkout.retrieved", label: "checkout.retrieved", desc: "Fired when a checkout session is retrieved" },
] as const;

export function renderCreateWebhookModal(props: CreateWebhookModalProps) {
  return html`
    <div class="console-modal-backdrop" @click=${props.onClose}>
      <div class="console-modal console-modal--lg" @click=${stopPropagation}>
        <div class="console-modal-header">
          <div>
            <div class="console-modal-title">Create webhook subscription</div>
            <div class="console-modal-subtitle">Subscribe to real-time events and deliver them to your endpoint.</div>
          </div>
          <button class="console-btn console-btn--ghost" style="padding: 4px;" @click=${props.onClose}>${icons.x}</button>
        </div>
        <div class="console-modal-body">
          <!-- Webhook URL -->
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-4);">
            <label class="console-label">Webhook URL <span class="console-gold-text">*</span></label>
            <input class="console-input" style="width: 100%;" placeholder="https://example.com/webhooks"
              .value=${props.url}
              @input=${(e: InputEvent) => props.onUrlChange((e.target as HTMLInputElement).value)} />
          </div>

          <!-- Event Types -->
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-4);">
            <label class="console-label">Event types</label>
            <div class="console-col" style="gap: 0;">
              ${WEBHOOK_EVENTS.map((ev) =>
                renderCheckboxRow(
                  ev.id,
                  ev.label,
                  ev.desc,
                  props.selectedEvents.has(ev.id),
                  props.onEventToggle,
                ),
              )}
            </div>
          </div>

          <!-- Secret -->
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-4);">
            <label class="console-label">Webhook secret <span class="console-faint">(optional)</span></label>
            <input class="console-input" style="width: 100%;" placeholder="whsec_..."
              .value=${props.secret}
              @input=${(e: InputEvent) => props.onSecretChange((e.target as HTMLInputElement).value)} />
          </div>

          <!-- Description -->
          <div class="console-col" style="gap: 6px; margin-bottom: var(--console-space-4);">
            <label class="console-label">Description <span class="console-faint">(optional)</span></label>
            <input class="console-input" style="width: 100%;" placeholder="Production webhook for..."
              .value=${props.description}
              @input=${(e: InputEvent) => props.onDescriptionChange((e.target as HTMLInputElement).value)} />
          </div>

          <!-- Active toggle -->
          <div class="console-row-between" style="margin-bottom: var(--console-space-2);">
            <div class="console-col" style="gap: 2px;">
              <span class="console-strong" style="font-size: var(--console-text-sm);">Active</span>
              <span class="console-helper" style="margin: 0;">Webhook will start receiving events immediately.</span>
            </div>
            <div class="console-toggle ${props.active ? "console-toggle--on" : ""}"
              @click=${props.onActiveToggle}></div>
          </div>
        </div>
        <div class="console-modal-footer">
          <button class="console-btn console-btn--secondary" @click=${props.onClose}>Cancel</button>
          <button class="console-btn console-btn--primary" ?disabled=${!props.url.trim()} @click=${props.onCreate}>Create webhook</button>
        </div>
      </div>
    </div>
  `;
}
