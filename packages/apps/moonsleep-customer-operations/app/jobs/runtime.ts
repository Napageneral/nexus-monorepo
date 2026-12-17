export interface GovernedConfigurationBasis {
  basis_type: "governed_configuration";
  actor_entity_id: string;
  policy_ref: string;
  reason: string;
  configuration_receipt_id: string;
  configuration_receipt_sha256: string;
}

export interface AcceptedObservationBasis {
  basis_type: "accepted_observation";
  observation_id: string;
  commit_receipt_id: string;
  commit_receipt_sha256: string;
}

export interface CoreGraphRelationshipValue {
  relationship_id: string;
  target_class: string;
  target_id: string;
  relationship_slot: string;
  cardinality: string;
  member_identity?: string | null;
  effective_from?: number | null;
  effective_through?: number | null;
  conclusion?: "present" | "withdrawn";
}

export interface CreateFacetAttachmentInput {
  id?: string;
  facet_definition_id: string;
  definition_version: number;
  subject_class: string;
  subject_id: string;
  domain_scope: string;
  attachment_slot: string;
  instance_key?: string | null;
  effective_from: number;
  effective_through?: number | null;
  values: Record<string, unknown>;
  relationships: CoreGraphRelationshipValue[];
  observation_refs: string[];
  basis: GovernedConfigurationBasis | AcceptedObservationBasis;
  idempotency_key: string;
  privacy_class?: string;
}

export interface DerivedRecordCommitRequest {
  source_record_id: string;
  producer_id: string;
  producer_version: string;
  assertion_id: string;
  assertion: Record<string, unknown>;
}

export function isAuthErrorMessage(raw: string): boolean {
  const value = raw.toLowerCase();
  return [
    /invalid[_ ]?api[_ ]?key/,
    "incorrect api key",
    "invalid token",
    "authentication",
    "re-authenticate",
    "oauth token refresh failed",
    // codex-cli, ChatGPT login: "Your access token could not be refreshed because your refresh
    // token was already used. Please log out and sign in again." (2026-09-18)
    "token could not be refreshed",
    "refresh token was already used",
    "log out and sign in again",
    "unauthorized",
    "forbidden",
    "access denied",
    "expired",
    "token has expired",
    /\b401\b/,
    /\b403\b/,
    "no credentials found",
    "no api key found",
  ].some((pattern) => (pattern instanceof RegExp ? pattern.test(value) : value.includes(pattern)));
}

export type DerivedRecordLookupRequest = Omit<DerivedRecordCommitRequest, "assertion">;
export type Row = Record<string, unknown>;
export interface JobScriptContext {
  job: { id: string; name: string; description: string | null; config: Row };
  run: { id: string; trigger_source: string | null; created_at: string };
  execution: { authority: { attempt_id: string } };
  abortSignal: AbortSignal;
  input: Row;
  invoke: <T = unknown>(method: string, params: Row) => Promise<T>;
  derivedRecords: {
    lookup(
      request: DerivedRecordLookupRequest,
    ): Promise<{ record_id: string; assertion: Row } | null>;
    commit(request: DerivedRecordCommitRequest): Promise<{ record_id: string }>;
  };
  log: Record<"info" | "warn" | "error", (message: string) => void>;
  now: Date;
}
export const MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID =
  "moonsleep.customer_operations.inspect";

type Session = Row & { id: string };
export type BoundResume = { cli_resume_id: string | null; compactions: number };

function parseBoundResume(value: unknown): BoundResume {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const { cli_resume_id, compactions } = value as Row;
    if (
      Object.keys(value).length === 2 &&
      Object.hasOwn(value, "cli_resume_id") &&
      Object.hasOwn(value, "compactions") &&
      (cli_resume_id === null ||
        (typeof cli_resume_id === "string" && /^[A-Za-z0-9._:-]+$/u.test(cli_resume_id))) &&
      typeof compactions === "number" &&
      Number.isSafeInteger(compactions) &&
      compactions >= 0
    ) {
      return { cli_resume_id, compactions };
    }
  }
  throw new Error("invalid bound session resume state");
}

export interface SessionAccess {
  listAgentSessions(query: Row): Promise<Session[]>;
  listAgentSessionMessages(id: string, limit: number): Promise<Row[]>;
  upsertAgentSession(row: Session): Promise<void>;
  getBoundResume(id: string): Promise<BoundResume>;
}

// Required host capabilities for the paired cutover. The resolver must scope these
// to the caller's bound workspace, agent, role and model, never to a caller-supplied path.
export function sessions(invoke: JobScriptContext["invoke"]): SessionAccess {
  return {
    listAgentSessions: async (query) =>
      (await invoke<{ sessions: Session[] }>("agents.sessions.bound.list", query)).sessions,
    // The host checks the stored session against the caller's bindings before disclosure.
    getBoundResume: async (id) =>
      parseBoundResume(await invoke("agents.sessions.bound.get", { session_id: id })),
    upsertAgentSession: async (row) => {
      const result = await invoke<{ session_id: string }>("agents.sessions.bound.ensure", {
        session_id: row.id,
        workspace_id: row.workspace_id,
        entity_id: row.entity_id,
        role_config_id: row.role_config_id,
        model_config_id: row.model_config_id,
      });
      if (result.session_id !== row.id) throw new Error("session binding not confirmed");
    },
    listAgentSessionMessages: async (id, limit) =>
      (await invoke<{ messages: Row[] }>("agents.sessions.history", { session_id: id, limit }))
        .messages,
  };
}

export interface PreparedWorkspace {
  sessionDir: string;
  links: { linked: string[]; kept: string[] };
  policy: {
    commit: string | null;
    copied: number;
    missing: string[];
    changed: boolean;
    changedFiles?: string[];
    error?: string;
  };
  compactions: number;
  lastRead: { commit?: string; compactions?: number } | null;
}
