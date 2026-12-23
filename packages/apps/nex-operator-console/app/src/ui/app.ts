import { LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { EventLogEntry } from "./app-events.ts";
import type { AppViewState } from "./app-view-state.ts";
import type { AclPermissionRequest } from "./controllers/acl-requests.ts";
import type { InstalledApp, InstalledAppMethod } from "./controllers/apps.ts";
import type {
  IdentityEntity,
  IdentityChannel,
  IdentityContact,
  IdentityGroup,
  IdentityGroupMember,
  IdentityMergeCandidate,
  IdentityPolicy,
} from "./controllers/identity.ts";
import type { IngressCredential } from "./controllers/ingress-credentials.ts";
import type { AdapterAuthField, AdapterConnectionEntry } from "./controllers/integrations.ts";
import type {
  RecordsChannelEntry,
  RecordsEntry,
  RecordsSearchEntry,
} from "./controllers/records.ts";
import type { Tab } from "./navigation.ts";
import type { RuntimeBrowserClient, RuntimeHelloOk } from "./runtime.ts";
import type { ResolvedTheme, ThemeMode } from "./theme.ts";
import type {
  ConfigSnapshot,
  ConfigUiHints,
  JobDefinition,
  JobQueueEntry,
  ScheduleJob,
  ScheduleRunLogEntry,
  ScheduleStatus,
  LogEntry,
  LogLevel,
  PresenceEntry,
  ChannelsStatusSnapshot,
  StatusSummary,
  NostrProfile,
} from "./types.ts";
import type { NostrProfileFormState } from "./views/channels.nostr-profile-form.ts";
import type { IdentitySubTab } from "./views/identity-view.ts";
import type { OperationsSubTab } from "./views/operations-view.ts";
import type { SystemSubTab } from "./views/system-view.ts";
import {
  handleChannelConfigReload as handleChannelConfigReloadInternal,
  handleChannelConfigSave as handleChannelConfigSaveInternal,
  handleNostrProfileCancel as handleNostrProfileCancelInternal,
  handleNostrProfileEdit as handleNostrProfileEditInternal,
  handleNostrProfileFieldChange as handleNostrProfileFieldChangeInternal,
  handleNostrProfileImport as handleNostrProfileImportInternal,
  handleNostrProfileSave as handleNostrProfileSaveInternal,
  handleNostrProfileToggleAdvanced as handleNostrProfileToggleAdvancedInternal,
  handleWhatsAppLogout as handleWhatsAppLogoutInternal,
  handleWhatsAppStart as handleWhatsAppStartInternal,
  handleWhatsAppWait as handleWhatsAppWaitInternal,
} from "./app-channels.ts";
import { DEFAULT_SCHEDULE_FORM, DEFAULT_LOG_LEVEL_FILTERS } from "./app-defaults.ts";
import {
  handleConnected,
  handleDisconnected,
  handleFirstUpdated,
  handleUpdated,
} from "./app-lifecycle.ts";
import { renderConsoleApp } from "../console/render-app.ts";
import { connectRuntime as connectRuntimeInternal } from "./app-runtime.ts";
import {
  exportLogs as exportLogsInternal,
  handleLogsScroll as handleLogsScrollInternal,
} from "./app-scroll.ts";
import {
  applySettings as applySettingsInternal,
  loadOverview as loadOverviewInternal,
  setTab as setTabInternal,
  setTheme as setThemeInternal,
  onPopState as onPopStateInternal,
} from "./app-settings.ts";
import { loadSettings, type UiSettings } from "./storage.ts";
import type { ScheduleFormState } from "./ui-types.ts";
declare global {
  interface Window {
    __NEXUS_OPERATOR_CONSOLE_BASE_PATH__?: string;
  }
}

@customElement("nexus-app")
export class NexusApp extends LitElement {
  @state() settings: UiSettings = loadSettings();
  @state() password = "";
  @state() tab: Tab = "home";
  @state() connected = false;
  @state() theme: ThemeMode = this.settings.theme ?? "system";
  @state() themeResolved: ResolvedTheme = "dark";
  @state() hello: RuntimeHelloOk | null = null;
  @state() lastError: string | null = null;
  @state() eventLog: EventLogEntry[] = [];
  private eventLogBuffer: EventLogEntry[] = [];

  @state() aclRequestsLoading = false;
  @state() aclRequestsError: string | null = null;
  @state() aclRequests: AclPermissionRequest[] = [];
  @state() aclRequestsResolvingId: string | null = null;
  @state() ingressCredentialsLoading = false;
  @state() ingressCredentialsError: string | null = null;
  @state() ingressCredentials: IngressCredential[] = [];
  @state() ingressCredentialsEntityIdFilter = "";
  @state() ingressCredentialCreateEntityId = "";
  @state() ingressCredentialCreateRole = "customer";
  @state() ingressCredentialCreateScopes = "ingress.chat";
  @state() ingressCredentialCreateLabel = "";
  @state() ingressCredentialCreateExpiresAt = "";
  @state() ingressCredentialCreating = false;
  @state() ingressCredentialBusyId: string | null = null;
  @state() identityLoading = false;
  @state() identityError: string | null = null;
  @state() identityMergeBusyId: string | null = null;
  @state() identityEntities: IdentityEntity[] = [];
  @state() identityContacts: IdentityContact[] = [];
  @state() identityChannels: IdentityChannel[] = [];
  @state() identityGroups: IdentityGroup[] = [];
  @state() identityPolicies: IdentityPolicy[] = [];
  @state() identityMergeCandidates: IdentityMergeCandidate[] = [];
  @state() identitySelectedEntityId: string | null = null;
  @state() identitySelectedEntity: IdentityEntity | null = null;
  @state() identitySelectedEntityContacts: IdentityContact[] = [];
  @state() identityEntityDetailLoading = false;
  @state() identitySelectedGroupId: string | null = null;
  @state() identitySelectedGroup: IdentityGroup | null = null;
  @state() identityGroupMembers: IdentityGroupMember[] = [];
  @state() identityGroupDetailLoading = false;
  @state() pendingRuntimeUrl: string | null = null;

  @state() configLoading = false;
  @state() configRaw = "{\n}\n";
  @state() configRawOriginal = "";
  @state() configValid: boolean | null = null;
  @state() configIssues: unknown[] = [];
  @state() configSaving = false;
  @state() configApplying = false;
  @state() updateRunning = false;
  @state() applySessionKey = this.settings.lastActiveSessionKey;
  @state() configSnapshot: ConfigSnapshot | null = null;
  @state() configSchema: unknown = null;
  @state() configSchemaVersion: string | null = null;
  @state() configSchemaLoading = false;
  @state() configUiHints: ConfigUiHints = {};
  @state() configForm: Record<string, unknown> | null = null;
  @state() configFormOriginal: Record<string, unknown> | null = null;
  @state() configFormDirty = false;
  @state() configFormMode: "form" | "raw" = "form";
  @state() configSearchQuery = "";
  @state() configActiveSection: string | null = null;
  @state() configActiveSubsection: string | null = null;

  @state() channelsLoading = false;
  @state() channelsSnapshot: ChannelsStatusSnapshot | null = null;
  @state() channelsError: string | null = null;
  @state() channelsLastSuccess: number | null = null;
  @state() whatsappLoginMessage: string | null = null;
  @state() whatsappLoginQrDataUrl: string | null = null;
  @state() whatsappLoginConnected: boolean | null = null;
  @state() whatsappBusy = false;
  @state() nostrProfileFormState: NostrProfileFormState | null = null;
  @state() nostrProfileAccountId: string | null = null;
  @state() integrationsLoading = false;
  @state() integrationsBusyAdapter: string | null = null;
  @state() integrationsBusyAction: string | null = null;
  @state() integrationsError: string | null = null;
  @state() integrationsMessage: string | null = null;
  @state() integrationsLoaded = false;
  @state() integrationsAdapters: AdapterConnectionEntry[] = [];
  @state() integrationsSelectedAdapter = "";
  @state() integrationsSessionId = "";
  @state() integrationsPayloadText = "{}";
  @state() integrationsPendingFields: AdapterAuthField[] = [];
  @state() integrationsInstructions: string | null = null;
  @state() appsLoading = false;
  @state() appsError: string | null = null;
  @state() installedApps: InstalledApp[] = [];
  @state() selectedAppId = "";
  @state() appMethodsLoading = false;
  @state() appMethodsError: string | null = null;
  @state() appMethods: InstalledAppMethod[] = [];

  @state() presenceLoading = false;
  @state() presenceEntries: PresenceEntry[] = [];
  @state() presenceError: string | null = null;
  @state() presenceStatus: string | null = null;

  @state() scheduleLoading = false;
  @state() scheduleJobDefinitions: JobDefinition[] = [];
  @state() scheduleJobs: ScheduleJob[] = [];
  @state() scheduleStatus: ScheduleStatus | null = null;
  @state() scheduleError: string | null = null;
  @state() scheduleForm: ScheduleFormState = { ...DEFAULT_SCHEDULE_FORM };
  @state() scheduleRunsJobId: string | null = null;
  @state() scheduleRuns: ScheduleRunLogEntry[] = [];
  @state() scheduleQueueEntries: JobQueueEntry[] = [];
  @state() scheduleBusy = false;
  @state() recordsLoading = false;
  @state() recordsError: string | null = null;
  @state() recordsItems: RecordsEntry[] = [];
  @state() recordsOffset = 0;
  @state() recordsLimit = 50;
  @state() recordsHasMore = false;
  @state() recordsPlatformFilter = "";
  @state() recordsChannelsLoading = false;
  @state() recordsChannels: RecordsChannelEntry[] = [];
  @state() recordsSearchQuery = "";
  @state() recordsSearchPlatform = "";
  @state() recordsSearchLoading = false;
  @state() recordsSearchResults: RecordsSearchEntry[] | null = null;

  @state() debugLoading = false;
  @state() debugStatus: StatusSummary | null = null;
  @state() debugCallMethod = "";
  @state() debugCallParams = "{}";
  @state() debugCallResult: string | null = null;
  @state() debugCallError: string | null = null;

  @state() logsLoading = false;
  @state() logsError: string | null = null;
  @state() logsFile: string | null = null;
  @state() logsEntries: LogEntry[] = [];
  @state() logsFilterText = "";
  @state() logsLevelFilters: Record<LogLevel, boolean> = {
    ...DEFAULT_LOG_LEVEL_FILTERS,
  };
  @state() logsAutoFollow = true;
  @state() logsTruncated = false;
  @state() logsCursor: number | null = null;
  @state() logsLastFetchAt: number | null = null;
  @state() logsLimit = 500;
  @state() logsMaxBytes = 250_000;
  @state() logsAtBottom = true;

  // New UI state for redesigned tabs
  @state() identitySubTab: IdentitySubTab = "entities";
  @state() operationsSubTab: OperationsSubTab = "overview";
  @state() systemSubTab: SystemSubTab = "overview";
  @state() adaptersSubTab: "overview" | "connect" = "overview";
  @state() accessSubTab: "requests" | "credentials" = "requests";
  @state() automationsSubTab: "schedule" | "automations" = "schedule";
  @state() directorySearchQuery = "";
  @state() directorySelectedEntityId: string | null = null;

  client: RuntimeBrowserClient | null = null;
  private logsPollInterval: number | null = null;
  private debugPollInterval: number | null = null;
  private logsScrollFrame: number | null = null;
  basePath = "";
  private popStateHandler = () =>
    onPopStateInternal(this as unknown as Parameters<typeof onPopStateInternal>[0]);
  private themeMedia: MediaQueryList | null = null;
  private themeMediaHandler: ((event: MediaQueryListEvent) => void) | null = null;
  private topbarObserver: ResizeObserver | null = null;

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    handleConnected(this as unknown as Parameters<typeof handleConnected>[0]);
  }

  protected firstUpdated() {
    handleFirstUpdated(this as unknown as Parameters<typeof handleFirstUpdated>[0]);
  }

  disconnectedCallback() {
    handleDisconnected(this as unknown as Parameters<typeof handleDisconnected>[0]);
    super.disconnectedCallback();
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    handleUpdated(this as unknown as Parameters<typeof handleUpdated>[0], changed);
  }

  connect() {
    connectRuntimeInternal(this as unknown as Parameters<typeof connectRuntimeInternal>[0]);
  }

  handleLogsScroll(event: Event) {
    handleLogsScrollInternal(
      this as unknown as Parameters<typeof handleLogsScrollInternal>[0],
      event,
    );
  }

  exportLogs(lines: string[], label: string) {
    exportLogsInternal(lines, label);
  }

  applySettings(next: UiSettings) {
    applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], next);
  }

  setTab(next: Tab) {
    setTabInternal(this as unknown as Parameters<typeof setTabInternal>[0], next);
  }

  setTheme(next: ThemeMode, context?: Parameters<typeof setThemeInternal>[2]) {
    setThemeInternal(this as unknown as Parameters<typeof setThemeInternal>[0], next, context);
  }

  async loadOverview() {
    await loadOverviewInternal(this as unknown as Parameters<typeof loadOverviewInternal>[0]);
  }

  async handleWhatsAppStart(force: boolean) {
    await handleWhatsAppStartInternal(this, force);
  }

  async handleWhatsAppWait() {
    await handleWhatsAppWaitInternal(this);
  }

  async handleWhatsAppLogout() {
    await handleWhatsAppLogoutInternal(this);
  }

  async handleChannelConfigSave() {
    await handleChannelConfigSaveInternal(this);
  }

  async handleChannelConfigReload() {
    await handleChannelConfigReloadInternal(this);
  }

  handleNostrProfileEdit(accountId: string, profile: NostrProfile | null) {
    handleNostrProfileEditInternal(this, accountId, profile);
  }

  handleNostrProfileCancel() {
    handleNostrProfileCancelInternal(this);
  }

  handleNostrProfileFieldChange(field: keyof NostrProfile, value: string) {
    handleNostrProfileFieldChangeInternal(this, field, value);
  }

  async handleNostrProfileSave() {
    await handleNostrProfileSaveInternal(this);
  }

  async handleNostrProfileImport() {
    await handleNostrProfileImportInternal(this);
  }

  handleNostrProfileToggleAdvanced() {
    handleNostrProfileToggleAdvancedInternal(this);
  }

  handleRuntimeUrlConfirm() {
    const nextRuntimeUrl = this.pendingRuntimeUrl;
    if (!nextRuntimeUrl) {
      return;
    }
    this.pendingRuntimeUrl = null;
    applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], {
      ...this.settings,
      runtimeUrl: nextRuntimeUrl,
    });
    this.connect();
  }

  handleRuntimeUrlCancel() {
    this.pendingRuntimeUrl = null;
  }

  render() {
    return renderConsoleApp(this as unknown as AppViewState);
  }
}
