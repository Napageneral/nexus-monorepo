import type { EventLogEntry } from "./app-events.ts";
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
import type { UiSettings } from "./storage.ts";
import type { ThemeTransitionContext } from "./theme-transition.ts";
import type { ThemeMode } from "./theme.ts";
import type {
  ChannelsStatusSnapshot,
  ConfigSnapshot,
  ConfigUiHints,
  JobDefinition,
  ScheduleJob,
  ScheduleRunLogEntry,
  ScheduleStatus,
  HealthSnapshot,
  LogEntry,
  LogLevel,
  NostrProfile,
  PresenceEntry,
  StatusSummary,
} from "./types.ts";
import type { ScheduleFormState } from "./ui-types.ts";
import type { AccessSubTab } from "./views/access-view.ts";
import type { AdaptersSubTab } from "./views/adapters-view.ts";
import type { AutomationsSubTab } from "./views/automations-view.ts";
import type { NostrProfileFormState } from "./views/channels.nostr-profile-form.ts";
import type { IdentitySubTab } from "./views/identity-view.ts";
import type { OperationsSubTab } from "./views/operations-view.ts";
import type { SystemSubTab } from "./views/system-view.ts";

export type AppViewState = {
  requestUpdate(): void;
  settings: UiSettings;
  password: string;
  tab: Tab;
  basePath: string;
  connected: boolean;
  theme: ThemeMode;
  themeResolved: "light" | "dark";
  hello: RuntimeHelloOk | null;
  lastError: string | null;
  eventLog: EventLogEntry[];
  aclRequestsLoading: boolean;
  aclRequestsError: string | null;
  aclRequests: AclPermissionRequest[];
  aclRequestsResolvingId: string | null;
  ingressCredentialsLoading: boolean;
  ingressCredentialsError: string | null;
  ingressCredentials: IngressCredential[];
  ingressCredentialsEntityIdFilter: string;
  ingressCredentialCreateEntityId: string;
  ingressCredentialCreateRole: string;
  ingressCredentialCreateScopes: string;
  ingressCredentialCreateLabel: string;
  ingressCredentialCreateExpiresAt: string;
  ingressCredentialCreating: boolean;
  ingressCredentialBusyId: string | null;
  identityLoading: boolean;
  identityError: string | null;
  identityMergeBusyId: string | null;
  identityEntities: IdentityEntity[];
  identityContacts: IdentityContact[];
  identityChannels: IdentityChannel[];
  identityGroups: IdentityGroup[];
  identityPolicies: IdentityPolicy[];
  identityMergeCandidates: IdentityMergeCandidate[];
  identitySelectedEntityId: string | null;
  identitySelectedEntity: IdentityEntity | null;
  identitySelectedEntityContacts: IdentityContact[];
  identityEntityDetailLoading: boolean;
  identitySelectedGroupId: string | null;
  identitySelectedGroup: IdentityGroup | null;
  identityGroupMembers: IdentityGroupMember[];
  identityGroupDetailLoading: boolean;
  pendingRuntimeUrl: string | null;
  configLoading: boolean;
  configRaw: string;
  configRawOriginal: string;
  configValid: boolean | null;
  configIssues: unknown[];
  configSaving: boolean;
  configApplying: boolean;
  updateRunning: boolean;
  applySessionKey: string;
  configSnapshot: ConfigSnapshot | null;
  configSchema: unknown;
  configSchemaVersion: string | null;
  configSchemaLoading: boolean;
  configUiHints: ConfigUiHints;
  configForm: Record<string, unknown> | null;
  configFormOriginal: Record<string, unknown> | null;
  configFormMode: "form" | "raw";
  configSearchQuery: string;
  configActiveSection: string | null;
  configActiveSubsection: string | null;
  channelsLoading: boolean;
  channelsSnapshot: ChannelsStatusSnapshot | null;
  channelsError: string | null;
  channelsLastSuccess: number | null;
  whatsappLoginMessage: string | null;
  whatsappLoginQrDataUrl: string | null;
  whatsappLoginConnected: boolean | null;
  whatsappBusy: boolean;
  nostrProfileFormState: NostrProfileFormState | null;
  nostrProfileAccountId: string | null;
  integrationsLoading: boolean;
  integrationsBusyAdapter: string | null;
  integrationsBusyAction: string | null;
  integrationsError: string | null;
  integrationsMessage: string | null;
  integrationsAdapters: AdapterConnectionEntry[];
  integrationsSelectedAdapter: string;
  integrationsSessionId: string;
  integrationsPayloadText: string;
  integrationsPendingFields: AdapterAuthField[];
  integrationsInstructions: string | null;
  appsLoading: boolean;
  appsError: string | null;
  installedApps: InstalledApp[];
  selectedAppId: string;
  appMethodsLoading: boolean;
  appMethodsError: string | null;
  appMethods: InstalledAppMethod[];
  configFormDirty: boolean;
  presenceLoading: boolean;
  presenceEntries: PresenceEntry[];
  presenceError: string | null;
  presenceStatus: string | null;
  scheduleLoading: boolean;
  scheduleJobDefinitions: JobDefinition[];
  scheduleJobs: ScheduleJob[];
  scheduleStatus: ScheduleStatus | null;
  scheduleError: string | null;
  scheduleForm: ScheduleFormState;
  scheduleRunsJobId: string | null;
  scheduleRuns: ScheduleRunLogEntry[];
  scheduleBusy: boolean;
  recordsLoading: boolean;
  recordsError: string | null;
  recordsItems: RecordsEntry[];
  recordsOffset: number;
  recordsLimit: number;
  recordsHasMore: boolean;
  recordsPlatformFilter: string;
  recordsChannelsLoading: boolean;
  recordsChannels: RecordsChannelEntry[];
  recordsSearchQuery: string;
  recordsSearchPlatform: string;
  recordsSearchLoading: boolean;
  recordsSearchResults: RecordsSearchEntry[] | null;
  debugLoading: boolean;
  debugStatus: StatusSummary | null;
  debugHealth: HealthSnapshot | null;
  debugCallMethod: string;
  debugCallParams: string;
  debugCallResult: string | null;
  debugCallError: string | null;
  logsLoading: boolean;
  logsError: string | null;
  logsFile: string | null;
  logsEntries: LogEntry[];
  logsFilterText: string;
  logsLevelFilters: Record<LogLevel, boolean>;
  logsAutoFollow: boolean;
  logsTruncated: boolean;
  logsCursor: number | null;
  logsLastFetchAt: number | null;
  logsLimit: number;
  logsMaxBytes: number;
  logsAtBottom: boolean;
  // UI state for redesigned tab shells
  identitySubTab: IdentitySubTab;
  operationsSubTab: OperationsSubTab;
  systemSubTab: SystemSubTab;
  adaptersSubTab: AdaptersSubTab;
  accessSubTab: AccessSubTab;
  automationsSubTab: AutomationsSubTab;
  directorySearchQuery: string;
  directorySelectedEntityId: string | null;

  client: RuntimeBrowserClient | null;
  connect: () => void;
  setTab: (tab: Tab) => void;
  setTheme: (theme: ThemeMode, context?: ThemeTransitionContext) => void;
  applySettings: (next: UiSettings) => void;
  loadOverview: () => Promise<void>;
  handleWhatsAppStart: (force: boolean) => Promise<void>;
  handleWhatsAppWait: () => Promise<void>;
  handleWhatsAppLogout: () => Promise<void>;
  handleChannelConfigSave: () => Promise<void>;
  handleChannelConfigReload: () => Promise<void>;
  handleNostrProfileEdit: (accountId: string, profile: NostrProfile | null) => void;
  handleNostrProfileCancel: () => void;
  handleNostrProfileFieldChange: (field: keyof NostrProfile, value: string) => void;
  handleNostrProfileSave: () => Promise<void>;
  handleNostrProfileImport: () => Promise<void>;
  handleNostrProfileToggleAdvanced: () => void;
  handleRuntimeUrlConfirm: () => void;
  handleRuntimeUrlCancel: () => void;
  handleConfigLoad: () => Promise<void>;
  handleConfigSave: () => Promise<void>;
  handleConfigApply: () => Promise<void>;
  handleConfigFormUpdate: (path: string, value: unknown) => void;
  handleConfigFormModeChange: (mode: "form" | "raw") => void;
  handleConfigRawChange: (raw: string) => void;
  handleScheduleToggle: (jobId: string, enabled: boolean) => Promise<void>;
  handleScheduleRun: (jobId: string) => Promise<void>;
  handleScheduleRemove: (jobId: string) => Promise<void>;
  handleScheduleAdd: () => Promise<void>;
  handleScheduleRunsLoad: (jobId: string) => Promise<void>;
  handleScheduleFormUpdate: (path: string, value: unknown) => void;
  handleLoadPresence: () => Promise<void>;
  handleLoadDebug: () => Promise<void>;
  handleLoadLogs: () => Promise<void>;
  handleDebugCall: () => Promise<void>;
  handleRunUpdate: () => Promise<void>;
  setPassword: (next: string) => void;
  exportLogs: (lines: string[], label: string) => void;
  handleLogsScroll: (event: Event) => void;
};
