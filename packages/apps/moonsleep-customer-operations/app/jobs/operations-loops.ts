import type {
  AcceptedObservationBasis,
  CreateFacetAttachmentInput,
  GovernedConfigurationBasis,
} from "./runtime.js";
import type { JobScriptContext } from "./runtime.js";
import { canonicalJsonSha256, canonicalJsonString } from "./canonical-json.js";
import {
  isProfileCounterpartyClass,
  loopConfigurationReceipt,
  loopEvidenceKeys,
  loopEvidenceSourceManifestSha256,
  loopHeadKey,
  LOOP_EVIDENCE_SET_DEFINITION_ID,
  type LoopEvent,
  type LoopIdentityInput,
  type OperationsLoopProfile,
} from "./operations-loops-contract.js";
import { asObject, asString, asNumber, errorMessage } from "./operations-values.js";

/**
 * Loop bookkeeping on the Core Graph, shared by operations agents and parametrized
 * by its loop profile: open or update a loop on every non-noise event, record turns and the ball,
 * keep the moving state in one facet read by id. Every call is idempotent per source record;
 * nothing here is a business effect: no external action. A failure here is
 * reported on the job output and never blocks admission.
 *
 * Runtime methods used (allowlisted per job): graph.configurations.register, loops.get,
 * loops.create, graph.relationships.assert, facets.definitions.get, facets.definitions.create,
 * facets.attachments.get, facets.attachments.list, facets.attachments.create,
 * facets.attachments.revise, and the memory evidence pipeline the loop's basis comes from.
 */
export const LOOP_RUNTIME_METHODS = [
  "facets.attachments.create",
  "facets.attachments.get",
  "facets.attachments.list",
  "facets.attachments.revise",
  "facets.definitions.create",
  "facets.definitions.get",
  "graph.configurations.register",
  "graph.relationships.assert",
  "loops.create",
  "loops.get",
  "memory.evidence.foundation.create",
  "memory.evidence.observations.commit",
  "memory.evidence.observations.head.get",
] as const;

type Invoke = JobScriptContext["invoke"];

export type LoopBasis = GovernedConfigurationBasis;

export type LoopState<C extends string = string, B extends string = string> = {
  loop_id: string;
  attachment_id: string | null;
  attachment_revision: number | null;
  counterparty_class: C;
  counterparty_email: string;
  counterparty_entity_id: string;
  subject: string;
  ball: "us" | "them" | B;
  state: "open" | "closed" | "superseded";
  opened_at: number;
  last_event_at: number;
  last_event_record_id: string;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  inbound_count: number;
  outbound_count: number;
  mailboxes: string[];
  thread_ids: string[];
  /** The last `eventRecordHistory` record ids folded into this state, oldest first. */
  event_record_ids: string[];
  order_refs: string[];
  hold_refs: string[];
  last_triage: string | null;
  last_triage_raw: string | null;
  last_investigation_run_id: string | null;
  waiting_since: number | null;
  policy_version: string;
};

export type LoopEventInput<C extends string = string> = {
  /** The message's external counterparty (never a staff address). */
  participantEmail: string;
  subject: unknown;
  direction: "inbound" | "outbound";
  counterpartyEntityId: string;
  agentEntityId: string;
  recordId: string;
  /** The immutable Record's payload digest: the evidence Episode cites it exactly. */
  payloadSha256: string;
  platform: string;
  mailbox: string | null;
  threadId: string | null;
  occurredAt: number;
  counterpartyClass?: C;
  orderRefs?: readonly string[];
  /** Structured references the loop identity may key on (supply: canonical subject id, topic); never displayed. */
  identity?: Readonly<Record<string, string>>;
  /**
   * The mailbox an outbound hands the conversation to: a hand-off, not an
   * answer. Kept as evidence, it never moves the ball or the reply clock, and the loop gains the mailbox.
   */
  handoffTo?: string | null;
};

export type LoopObservationInput<C extends string = string, B extends string = string> = {
  loopId: string;
  recordId: string;
  payloadSha256: string;
  platform: string;
  direction: "inbound" | "outbound";
  mailbox: string | null;
  threadId: string | null;
  counterpartyEmail: string;
  counterpartyClass: C;
  counterpartyEntityId: string;
  actorEntityId: string;
  subject: string;
  occurredAt: number;
  event: LoopEvent;
  ball: "us" | "them" | B;
  /** Distinguishes the observation of one record from a turn on it. */
  observationKey: string;
  runId?: string | null;
  triage?: string | null;
};

export type LoopEventResult<C extends string = string, B extends string = string> = {
  loop_id: string;
  created: boolean;
  /** True when the state already carried this record: nothing was written. */
  replayed: boolean;
  ball: "us" | "them" | B;
  counterparty_class: C;
  state_revision: number | null;
};

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(asString).filter(Boolean);
  }
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      return asStringList(JSON.parse(value));
    } catch {
      return [];
    }
  }
  return [];
}

function missingObject(error: unknown, expected: string): boolean {
  const message = errorMessage(error);
  return /^object_not_found(?:$|:)/u.test(message) || message.endsWith(expected + " not found");
}

/**
 * The object is there already (a create raced or replayed); not a failure for bookkeeping.
 * Deliberately narrow: "duplicate relationship head in mutation" is a validation failure, not
 * presence, and swallowing it once left a loop unopened while the run reported "not found".
 */
function isAlreadyPresent(error: unknown): boolean {
  return /already_exists|already exists/iu.test(errorMessage(error));
}

/**
 * The revision we wrote against moved, or another writer created the state facet first (two
 * mailboxes receive one email as two Records and both intakes open the same loop at once;
 * production 2026-09-15 04:25Z: "canonical subject already has an active attachment in this
 * slot"): re-read and fold again.
 */
function isRevisionConflict(error: unknown): boolean {
  return /revision_conflict|revision is stale|revision stale|already has an active attachment/iu.test(
    errorMessage(error),
  );
}

/** Same idempotency key, different payload: the state moved between attempts; re-read decides. */
function isIdempotencyConflict(error: unknown): boolean {
  return /idempotency_conflict|different semantics/iu.test(errorMessage(error));
}

function unique(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).toSorted();
}

/** The one governed-configuration receipt every loop write cites; registered once, replayed after. */
export async function ensureLoopBasis(
  invoke: Invoke,
  profile: OperationsLoopProfile,
  actorEntityId: string,
): Promise<LoopBasis> {
  const receipt = loopConfigurationReceipt(profile, actorEntityId);
  const basis: LoopBasis = {
    basis_type: "governed_configuration",
    actor_entity_id: actorEntityId,
    policy_ref: profile.policyRef,
    reason: profile.policyReason,
    configuration_receipt_id: receipt.id,
    configuration_receipt_sha256: receipt.sha256,
  };
  try {
    await invoke("graph.configurations.register", {
      actor_entity_id: actorEntityId,
      policy_ref: profile.policyRef,
      reason: profile.policyReason,
      configuration_receipt_id: receipt.id,
      configuration_receipt_sha256: receipt.sha256,
      idempotency_key: `${receipt.id}:register`,
    });
  } catch (error) {
    if (!isAlreadyPresent(error) && !isIdempotencyConflict(error)) {
      throw error;
    }
  }
  return basis;
}

export async function ensureOperationsFacetDefinition(
  invoke: Invoke,
  basis: LoopBasis,
  owner: { domain: string; ownerPackage: string },
  facet: OperationsLoopProfile["stateFacet"],
  usage: "state" | "cursor" | "watch",
) {
  const { id, version } = facet;
  const state = usage === "state";
  const cursor = usage === "cursor";
  try {
    const existing = await invoke<{ definition?: unknown }>("facets.definitions.get", {
      id,
      definition_version: version,
    });
    if (asString(asObject(existing.definition).id) === id) {
      return;
    }
  } catch (error) {
    const missing = state
      ? /facet_definition_version_not_found|Facet Definition .+ not found/iu
      : /not_found|not found/iu;
    if (!missing.test(errorMessage(error))) {
      throw error;
    }
  }
  const definition = {
    id,
    definition_version: version,
    predecessor_definition_version: null,
    name: facet.name,
    domain_scope: owner.domain,
    compatible_subject_classes: [cursor ? "nex.entity" : "nex.loop"],
    attachment_cardinality: cursor ? "optional_many" : "optional_one",
    attachment_slots: [facet.slot],
    attribute_contract: facet.attributes.map((attribute) => ({
      property_id: attribute.property_id,
      value_type: attribute.value_type,
      required: attribute.required,
      privacy_class: "internal",
    })),
    relationship_contract: [],
    validation_contract: {},
    renderer_contract: {},
    authority_contract: {
      action_authority: false,
      provider_mutation_authority: false,
      resource_mutation_authority: false,
      implicit_creation_authority: false,
    },
    migration_contract: {},
    owner_package: owner.ownerPackage,
  };
  // Registration receipts predate the shared writer. Preserve both byte contracts.
  const sourceManifestSha256 = canonicalJsonSha256(definition);
  const registrationReceipt = state
    ? {
        id: `regrcpt_${id.replaceAll(".", "_")}_v${version}`,
        definition_id: id,
        definition_version: version,
        source_manifest_sha256: sourceManifestSha256,
        policy_ref: basis.policy_ref,
      }
    : {
        id: `facet-registration:${id}:${version}`,
        facet_definition_id: id,
        definition_version: version,
        source_manifest_sha256: sourceManifestSha256,
        configuration_receipt_id: basis.configuration_receipt_id,
      };
  try {
    await invoke("facets.definitions.create", {
      ...definition,
      source_manifest_sha256: sourceManifestSha256,
      basis,
      registration_receipt_id: registrationReceipt.id,
      registration_receipt_sha256: canonicalJsonSha256(registrationReceipt),
      idempotency_key: state ? `${registrationReceipt.id}:create` : `${id}:${version}:register`,
    });
  } catch (error) {
    const conflict = state
      ? isAlreadyPresent(error) || isIdempotencyConflict(error)
      : cursor
        ? /already|idempotency|revision/iu.test(errorMessage(error))
        : isAlreadyPresent(error) ||
          isRevisionConflict(error) ||
          /idempotency/iu.test(errorMessage(error));
    if (!conflict) {
      throw error;
    }
  }
}

export function ensureLoopStateFacetDefinition(
  invoke: Invoke,
  profile: OperationsLoopProfile,
  basis: LoopBasis,
) {
  return ensureOperationsFacetDefinition(invoke, basis, profile, profile.stateFacet, "state");
}

/** The store's stable member identity for a many-valued relationship target (core-graph-store: resolution()). */
export function relationshipMemberIdentity(targetClass: string, targetId: string): string {
  return canonicalJsonSha256({
    subject_class: targetClass,
    canonical_subject_id: targetId,
  });
}

/**
 * Relationship ids and slots are the object contract's keys exactly (core-graph-validation.ts:
 * nex.loop initiated_by/initiator, participant/participant, expected_contributor,
 * evidence_record); many targets share one id and are keyed per member by the store. The
 * member identity is the target's canonical identity digest: two members without one are a
 * "duplicate relationship head in mutation", and any other value is refused as "member identity
 * must equal stable target digest". Entity ids here are canonical (contacts.observe returns the
 * canonical Entity), so the digest is computable before the write.
 */
function relationship(
  id: string,
  slot: string,
  cardinality: "required_one" | "required_many" | "optional_many",
  targetClass: string,
  targetId: string,
) {
  const many = cardinality !== "required_one";
  return {
    relationship_id: id,
    target_class: targetClass,
    target_id: targetId,
    relationship_slot: slot,
    cardinality,
    ...(many
      ? {
          member_identity: relationshipMemberIdentity(targetClass, targetId),
        }
      : {}),
  };
}

async function readLoopRow(
  invoke: Invoke,
  loopId: string,
): Promise<{ id: string; revision: number; lifecycle_state: string } | null> {
  try {
    const result = await invoke<{ loop?: unknown }>("loops.get", {
      id: loopId,
    });
    const loop = asObject(result.loop);
    const revision = asNumber(loop.revision);
    const state = asString(loop.lifecycle_state);
    if (
      loop.id !== loopId ||
      revision === null ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !["open", "closed", "superseded"].includes(state)
    ) {
      throw new Error("Invalid loop identity, revision or state");
    }
    return { id: loopId, revision, lifecycle_state: state };
  } catch (error) {
    if (missingObject(error, `loop ${loopId}`)) {
      return null;
    }
    throw error;
  }
}

function loopStateFromAttachment<C extends string, B extends string>(
  profile: OperationsLoopProfile<C, B>,
  loopId: string,
  attachment: Record<string, unknown>,
): LoopState<C, B> {
  const values = asObject(attachment.values);
  const state = values.state;
  const revision = asNumber(attachment.revision);
  if (
    !loopId ||
    attachment.id !== loopStateAttachmentId(loopId) ||
    attachment.subject_id !== loopId ||
    attachment.subject_class !== "nex.loop" ||
    attachment.lifecycle_state !== "active" ||
    attachment.facet_definition_id !== profile.stateFacet.id ||
    attachment.definition_version !== profile.stateFacet.version ||
    attachment.domain_scope !== profile.domain ||
    attachment.attachment_slot !== profile.stateFacet.slot ||
    attachment.instance_key != null ||
    revision === null ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (state !== "open" && state !== "closed" && state !== "superseded")
  ) {
    throw new Error("Invalid or unavailable loop state attachment");
  }
  const counterpartyClass = asString(values.counterparty_class);
  const ball = asString(values.ball);
  return {
    loop_id: loopId,
    attachment_id: attachment.id,
    attachment_revision: revision,
    counterparty_class: isProfileCounterpartyClass(profile, counterpartyClass)
      ? counterpartyClass
      : profile.defaultCounterpartyClass,
    counterparty_email: asString(values.counterparty_email),
    counterparty_entity_id: asString(values.counterparty_entity_id),
    subject: asString(values.subject),
    ball: profile.ballValues.find((value) => value === ball) ?? "us",
    state,
    opened_at: asNumber(values.opened_at) ?? 0,
    last_event_at: asNumber(values.last_event_at) ?? 0,
    last_event_record_id: asString(values.last_event_record_id),
    last_inbound_at: asNumber(values.last_inbound_at),
    last_outbound_at: asNumber(values.last_outbound_at),
    inbound_count: asNumber(values.inbound_count) ?? 0,
    outbound_count: asNumber(values.outbound_count) ?? 0,
    mailboxes: asStringList(values.mailboxes_json),
    thread_ids: asStringList(values.thread_ids_json),
    event_record_ids: asStringList(values.event_record_ids_json),
    order_refs: asStringList(values.order_refs_json),
    hold_refs: asStringList(values.hold_refs_json),
    last_triage: asString(values.last_triage) || null,
    last_triage_raw: asString(values.last_triage_raw) || null,
    last_investigation_run_id: asString(values.last_investigation_run_id) || null,
    waiting_since: asNumber(values.waiting_since),
    policy_version: asString(values.policy_version) || profile.policyVersion,
  };
}

/** The one state attachment a loop has; its id is deterministic so it is read by id. */
export function loopStateAttachmentId(loopId: string): string {
  return `${loopId}:state`;
}

/** Enumerate just this owner's working state. A page budget is explicit and never implies completeness. */
export async function listLoopStates<C extends string, B extends string>(
  invoke: Invoke,
  profile: OperationsLoopProfile<C, B>,
  maxPages?: number,
) {
  const states = new Map<
    string,
    { loopId: string; state: LoopState<C, B>; updatedAt: number | null }
  >();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page = asObject(
      await invoke("facets.attachments.list", {
        facet_definition_id: profile.stateFacet.id,
        lifecycle_state: "active",
        limit: 200,
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (!Array.isArray(page.items)) {
      throw new Error("Missing loop state page");
    }
    for (const value of page.items) {
      const row = asObject(value);
      const loopId = asString(row.subject_id);
      const state = loopStateFromAttachment(profile, loopId, row);
      // A state can move forward during keyset paging. Avoid inspecting it twice.
      const previous = states.get(loopId);
      if (!previous || Number(row.revision) > Number(previous.state.attachment_revision)) {
        states.set(loopId, { loopId, state, updatedAt: asNumber(row.updated_at) });
      }
    }
    if (page.next_cursor === null) {
      return { states: [...states.values()], truncated: false };
    }
    cursor = asString(page.next_cursor);
    if (!cursor || cursors.has(cursor)) {
      throw new Error("Missing or repeated loop state cursor");
    }
    cursors.add(cursor);
    if (maxPages !== undefined && cursors.size >= maxPages) {
      return { states: [...states.values()], truncated: true };
    }
  }
}

/** Point reads use the state's deterministic attachment ID. */
export async function readLoopState<C extends string, B extends string>(
  invoke: Invoke,
  profile: OperationsLoopProfile<C, B>,
  loopId: string,
): Promise<LoopState<C, B> | null> {
  try {
    const got = asObject(
      await invoke("facets.attachments.get", { id: loopStateAttachmentId(loopId) }),
    );
    return loopStateFromAttachment(profile, loopId, asObject(got.attachment));
  } catch (error) {
    if (missingObject(error, `Facet ${loopStateAttachmentId(loopId)}`)) {
      return null;
    }
    throw error;
  }
}

function stateValues(state: LoopState): Record<string, string | number> {
  const values: Record<string, string | number> = {
    counterparty_class: state.counterparty_class,
    counterparty_email: state.counterparty_email,
    counterparty_entity_id: state.counterparty_entity_id,
    subject: state.subject,
    ball: state.ball,
    state: state.state,
    opened_at: state.opened_at,
    last_event_at: state.last_event_at,
    last_event_record_id: state.last_event_record_id,
    inbound_count: state.inbound_count,
    outbound_count: state.outbound_count,
    mailboxes_json: JSON.stringify(state.mailboxes),
    thread_ids_json: JSON.stringify(state.thread_ids),
    event_record_ids_json: JSON.stringify(state.event_record_ids),
    order_refs_json: JSON.stringify(state.order_refs),
    hold_refs_json: JSON.stringify(state.hold_refs),
    policy_version: state.policy_version,
  };
  if (state.last_inbound_at !== null) {
    values.last_inbound_at = state.last_inbound_at;
  }
  if (state.last_outbound_at !== null) {
    values.last_outbound_at = state.last_outbound_at;
  }
  if (state.last_triage) {
    values.last_triage = state.last_triage;
  }
  if (state.last_triage_raw) {
    values.last_triage_raw = state.last_triage_raw;
  }
  if (state.last_investigation_run_id) {
    values.last_investigation_run_id = state.last_investigation_run_id;
  }
  if (state.waiting_since !== null) {
    values.waiting_since = state.waiting_since;
  }
  return values;
}

// Each owner supplies its own definition and values. Report the revision in
// the matching response, never the revision we hoped to write. A lost reply
// may follow a committed checkpoint. Do not retry it or suppress its wake.
export async function writeOperationsFacet(
  invoke: Invoke,
  previous: { attachment_id: string | null; revision: number | null } | null,
  input: Omit<
    CreateFacetAttachmentInput,
    "relationships" | "effective_through" | "privacy_class"
  > & { id: string },
): Promise<number | null> {
  const base = previous?.attachment_id && previous.revision !== null ? previous : null;
  const id = base?.attachment_id ?? input.id;
  const payload = {
    ...input,
    id,
    effective_through: null,
    relationships: [],
    privacy_class: "internal",
  };
  const response = base
    ? await invoke("facets.attachments.revise", {
        ...payload,
        expected_revision: base.revision,
        lifecycle_state: "active",
        definition_migration_receipt: null,
      })
    : await invoke("facets.attachments.create", payload);
  const row = asObject(asObject(response).attachment);
  const revision = asNumber(row.revision);
  if (
    revision === null ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision !== (base?.revision ?? 0) + 1 ||
    row.id !== id ||
    row.subject_id !== input.subject_id ||
    row.subject_class !== input.subject_class ||
    row.facet_definition_id !== input.facet_definition_id ||
    row.definition_version !== input.definition_version ||
    row.domain_scope !== input.domain_scope ||
    row.attachment_slot !== input.attachment_slot ||
    row.instance_key !== input.instance_key ||
    row.lifecycle_state !== "active" ||
    row.effective_from !== input.effective_from ||
    row.effective_through !== null ||
    canonicalJsonString(row.observation_refs ?? null) !==
      canonicalJsonString(input.observation_refs) ||
    canonicalJsonString(row.values ?? null) !== canonicalJsonString(input.values)
  ) {
    return null;
  }
  return revision;
}

export async function writeLoopState(
  invoke: Invoke,
  profile: OperationsLoopProfile,
  params: {
    state: LoopState;
    basis: LoopBasis;
    evidenceRecordId: string;
    idempotencyKey: string;
  },
): Promise<number | null> {
  const { state, basis } = params;
  return writeOperationsFacet(
    invoke,
    { attachment_id: state.attachment_id, revision: state.attachment_revision },
    {
      id: loopStateAttachmentId(state.loop_id),
      facet_definition_id: profile.stateFacet.id,
      definition_version: profile.stateFacet.version,
      subject_class: "nex.loop",
      subject_id: state.loop_id,
      domain_scope: profile.domain,
      attachment_slot: profile.stateFacet.slot,
      instance_key: null,
      effective_from: state.opened_at,
      values: stateValues(state),
      observation_refs: [params.evidenceRecordId],
      basis,
      idempotency_key: params.idempotencyKey,
    },
  );
}

const LOOP_STATE_WRITE_ATTEMPTS = 3;
const OBSERVATION_COMMIT_ATTEMPTS = 3;

function isStaleHead(error: unknown): boolean {
  return /stale observation head/iu.test(errorMessage(error));
}

/**
 * Write the evidence a loop event stands on and commit the Observation the graph will accept:
 * one Episode over the message Record, one message Fact, one sealed set, one loop_event
 * Observation advancing the loop's head. Every id derives from the idempotency keys, so a replay
 * returns the same receipt. Returns the accepted-observation basis for loops.create and
 * commitments.create.
 */
export async function acceptLoopObservation<C extends string, B extends string>(
  invoke: Invoke,
  profile: OperationsLoopProfile<C, B>,
  input: LoopObservationInput<C, B>,
): Promise<AcceptedObservationBasis> {
  const keys = loopEvidenceKeys(profile, input.loopId, input.recordId);
  const actorRef = `agent:${input.actorEntityId}`;
  const entityIds = unique([input.counterpartyEntityId, input.actorEntityId]);
  const sourceRecordRefs = [
    {
      recordId: input.recordId,
      payloadSha256: input.payloadSha256,
      fragmentRefs: [],
    },
  ];
  const factPayload = {
    record_id: input.recordId,
    direction: input.direction,
    platform: input.platform,
    mailbox: input.mailbox,
    thread_id: input.threadId,
    counterparty_email: input.counterpartyEmail,
    counterparty_class: input.counterpartyClass,
    subject: input.subject,
    occurred_at: input.occurredAt,
  };
  const foundation = asObject(
    await invoke("memory.evidence.foundation.create", {
      episode: {
        title: `${profile.evidence.episodeTitlePrefix} ${input.recordId.slice(0, 23)}`,
        purpose: profile.evidence.episodePurpose,
        sourceRecordRefs,
        metadata: {
          loop_id: input.loopId,
          domain: profile.domain,
        },
        sealedBy: actorRef,
        idempotencyKey: keys.episode,
      },
      facts: [
        {
          profileId: profile.evidence.messageFactProfileId,
          profileVersion: profile.evidence.profileVersion,
          payload: factPayload,
          summary:
            `${input.direction} ${input.counterpartyClass} message from ${input.counterpartyEmail}: ${input.subject}`.slice(
              0,
              400,
            ),
          subjectType: "nex.record",
          subjectRef: input.recordId,
          producerId: profile.ownerPackage,
          producerVersion: profile.policyVersion,
          extractionPolicyRef: profile.policyRef,
          sourceRecordRefs,
          entityIds,
          asOf: input.occurredAt,
          idempotencyKey: keys.fact,
        },
      ],
      sets: [
        {
          definitionId: LOOP_EVIDENCE_SET_DEFINITION_ID,
          idempotencyKey: keys.set,
          evidenceScope: {
            domain: profile.domain,
            purpose: "loop_event",
            resolverId: profile.evidence.resolverId,
            resolverPolicyVersion: profile.policyRef,
            targetProfileId: profile.evidence.eventObservationProfileId,
            targetProfileVersion: profile.evidence.profileVersion,
            allowedFactProfiles: [
              {
                profileId: profile.evidence.messageFactProfileId,
                profileVersion: profile.evidence.profileVersion,
              },
            ],
            sourceManifestSha256: loopEvidenceSourceManifestSha256(profile),
          },
          members: [{ memberId: keys.factId, position: 0 }],
          sealedBy: actorRef,
        },
      ],
    }),
  );
  const sets = Array.isArray(foundation.sets) ? foundation.sets : [];
  const setId = asString(asObject(asObject(sets[0]).set).id);
  if (!setId) {
    throw new Error("loop evidence foundation returned no sealed set");
  }
  const observationPayload = {
    loop_id: input.loopId,
    event: input.event,
    record_id: input.recordId,
    direction: input.direction,
    counterparty_email: input.counterpartyEmail,
    counterparty_class: input.counterpartyClass,
    subject: input.subject,
    occurred_at: input.occurredAt,
    ball: input.ball,
    run_id: input.runId ?? null,
    triage: input.triage ?? null,
  };
  const headKey = loopHeadKey(profile, input.loopId);
  for (let attempt = 1; attempt <= OBSERVATION_COMMIT_ATTEMPTS; attempt += 1) {
    const head = asObject(await invoke("memory.evidence.observations.head.get", { headKey }));
    const expectedHeadId = asString(asObject(head.item).head_element_id) || null;
    try {
      const committed = asObject(
        await invoke("memory.evidence.observations.commit", {
          headKey,
          expectedHeadId,
          inputSetId: setId,
          profileId: profile.evidence.eventObservationProfileId,
          profileVersion: profile.evidence.profileVersion,
          payload: observationPayload,
          summary:
            `loop ${input.event}: ${input.direction} from ${input.counterpartyEmail}, ball ${input.ball}`.slice(
              0,
              400,
            ),
          subjectType: profile.evidence.observationSubjectType,
          subjectRef: input.loopId,
          factDispositions: [{ factElementId: keys.factId, disposition: "supports" }],
          entityIds,
          resolverId: profile.evidence.resolverId,
          resolverVersion: profile.evidence.resolverVersion,
          resolverPolicyVersion: profile.policyRef,
          actorRef,
          policyRef: profile.policyRef,
          idempotencyKey: input.observationKey,
          asOf: input.occurredAt,
        }),
      );
      const item = asObject(committed.item);
      const observationId = asString(asObject(item.observation).id);
      const receipt = asObject(item.receipt);
      const receiptId = asString(receipt.receipt_id);
      if (!observationId || !receiptId) {
        throw new Error("loop observation commit returned no observation or receipt");
      }
      return {
        basis_type: "accepted_observation",
        observation_id: observationId,
        commit_receipt_id: receiptId,
        // The ledger stores canonicalJsonString(receipt); the graph hashes that text.
        commit_receipt_sha256: canonicalJsonSha256(receipt),
      };
    } catch (error) {
      if (!isStaleHead(error) || attempt === OBSERVATION_COMMIT_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw new Error(`loop ${input.loopId} observation head kept moving`);
}

function appendRecordId(ids: readonly string[], recordId: string, history: number): string[] {
  return [...ids.filter((id) => id !== recordId), recordId].slice(-history);
}

function stateHasRecord(state: LoopState, recordId: string): boolean {
  return state.last_event_record_id === recordId || state.event_record_ids.includes(recordId);
}

/**
 * Fold one message into the loop state. Pure. A message older than the loop's newest event never
 * moves the ball, the last event or the reply clock: a delayed inbound processed after our reply
 * must not hand the ball back to us, and a delayed outbound must not clear an inbound we still owe
 * (review 2026-09-15). Counts, mailboxes, thread ids and order refs always merge.
 */
export function mergeLoopEvent<C extends string, B extends string>(
  profile: OperationsLoopProfile<C, B>,
  previous: LoopState<C, B> | null,
  input: LoopEventInput<C>,
  counterpartyClass: C,
  loopId: string,
): LoopState<C, B> {
  const handoff = input.direction === "outbound" && Boolean(input.handoffTo);
  const ball = input.direction === "inbound" || handoff ? "us" : "them";
  const subject = (asString(input.subject) || "(no subject)").slice(0, profile.subjectDisplayLimit);
  const eventMailboxes = [
    ...(input.mailbox ? [input.mailbox] : []),
    ...(handoff && input.handoffTo ? [input.handoffTo] : []),
  ];
  if (!previous) {
    return {
      loop_id: loopId,
      attachment_id: null,
      attachment_revision: null,
      counterparty_class: counterpartyClass,
      counterparty_email: input.participantEmail.toLowerCase().trim(),
      counterparty_entity_id: input.counterpartyEntityId,
      subject,
      ball,
      state: "open",
      opened_at: input.occurredAt,
      last_event_at: input.occurredAt,
      last_event_record_id: input.recordId,
      last_inbound_at: input.direction === "inbound" ? input.occurredAt : null,
      last_outbound_at: input.direction === "outbound" && !handoff ? input.occurredAt : null,
      inbound_count: input.direction === "inbound" ? 1 : 0,
      outbound_count: input.direction === "outbound" ? 1 : 0,
      mailboxes: unique(eventMailboxes),
      thread_ids: input.threadId ? [input.threadId] : [],
      event_record_ids: [input.recordId],
      order_refs: unique([...(input.orderRefs ?? [])]),
      hold_refs: [],
      last_triage: null,
      last_triage_raw: null,
      last_investigation_run_id: null,
      waiting_since: ball === "us" ? input.occurredAt : null,
      policy_version: profile.policyVersion,
    };
  }
  // An automatic send or a hand-off is kept as evidence and counted, but never moves the ball, the
  // reply clock or the last outbound.
  const automatic = profile.isAutomaticOutbound(input) || handoff;
  const newer = input.occurredAt >= previous.last_event_at && !automatic;
  const nextBall = newer && previous.state === "open" ? ball : previous.ball;
  return {
    ...previous,
    counterparty_class:
      previous.counterparty_class === profile.defaultCounterpartyClass
        ? counterpartyClass
        : previous.counterparty_class,
    ball: nextBall,
    last_event_at: automatic
      ? previous.last_event_at
      : Math.max(previous.last_event_at, input.occurredAt),
    last_event_record_id: newer ? input.recordId : previous.last_event_record_id,
    last_inbound_at:
      input.direction === "inbound"
        ? Math.max(previous.last_inbound_at ?? 0, input.occurredAt)
        : previous.last_inbound_at,
    last_outbound_at:
      input.direction === "outbound" && !automatic
        ? Math.max(previous.last_outbound_at ?? 0, input.occurredAt)
        : previous.last_outbound_at,
    inbound_count: previous.inbound_count + (input.direction === "inbound" ? 1 : 0),
    outbound_count: previous.outbound_count + (input.direction === "outbound" ? 1 : 0),
    mailboxes: unique([...previous.mailboxes, ...eventMailboxes]),
    thread_ids: unique([...previous.thread_ids, ...(input.threadId ? [input.threadId] : [])]),
    event_record_ids: appendRecordId(
      previous.event_record_ids,
      input.recordId,
      profile.eventRecordHistory,
    ),
    order_refs: unique([...previous.order_refs, ...(input.orderRefs ?? [])]),
    waiting_since: !newer
      ? previous.waiting_since
      : nextBall === "us"
        ? previous.ball === "us"
          ? (previous.waiting_since ?? input.occurredAt)
          : input.occurredAt
        : null,
  };
}

/**
 * Open the loop for a message or update it: the ball flips to us on their inbound and to them on
 * our outbound; every message becomes an evidence relationship; the state facet carries the counts,
 * mailboxes, thread ids and the last events. Idempotent per record id in any order: a record the
 * state already carries writes nothing. A concurrent writer moving the facet is answered by a fresh
 * read and another fold, a few times; a conflict that survives that is reported, never swallowed.
 */
const MAX_SUCCESSOR_HOPS = 3;

function nonRetryableLoopError(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

const LOOP_BOOKKEEPING_BUDGET_MS = 30_000;

/**
 * Admission may continue when the graph refuses or stalls. The profile keeps
 * its own identity rules, and a later event can repair the idempotent write.
 */
export async function recordIntakeLoop<C extends string, B extends string>(
  ctx: JobScriptContext,
  profile: OperationsLoopProfile<C, B>,
  input: LoopEventInput<C>,
): Promise<Record<string, unknown>> {
  const loopId = profile.loopId(input);
  if (ctx.abortSignal.aborted) {
    return { loop_id: loopId, error: "run aborted before loop bookkeeping" };
  }
  const budgetMs =
    Number(asObject(ctx.job.config).loop_bookkeeping_budget_ms) || LOOP_BOOKKEEPING_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`loop bookkeeping exceeded ${budgetMs} ms; admission continued`));
    }, budgetMs);
  });
  try {
    // The race observes late rejections even after the budget expires.
    return await Promise.race([recordLoopEvent(ctx, profile, input), budget]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.log.warn(
      `${profile.domain} intake loop bookkeeping failed for ${input.recordId}: ${message}`,
    );
    return { loop_id: loopId, error: message };
  } finally {
    clearTimeout(timer);
  }
}

function requireOpenLoop(
  loop: { lifecycle_state: string } | null,
  working: { state: string } | null,
) {
  if ((loop && loop.lifecycle_state !== "open") || (working && working.state !== "open")) {
    throw new Error("Loop closed or superseded while recording an event");
  }
}

export async function recordLoopEvent<C extends string, B extends string>(
  ctx: Pick<JobScriptContext, "invoke">,
  profile: OperationsLoopProfile<C, B>,
  input: LoopEventInput<C>,
): Promise<LoopEventResult<C, B>> {
  const invoke = ctx.invoke;
  const identity: LoopIdentityInput = {
    participantEmail: input.participantEmail,
    subject: input.subject,
    counterpartyEntityId: input.counterpartyEntityId,
    identity: input.identity,
  };
  let loopId = profile.loopId(identity);
  const counterpartyClass: C =
    input.counterpartyClass ?? profile.counterpartyClassForEmail(input.participantEmail);
  const basis = await ensureLoopBasis(invoke, profile, input.agentEntityId);
  await ensureLoopStateFacetDefinition(invoke, profile, basis);
  const ball = input.direction === "inbound" ? "us" : "them";
  const subject = asString(input.subject) || "(no subject)";

  let loop = await readLoopRow(invoke, loopId);
  let created = false;
  let previousState = loop ? await readLoopState(invoke, profile, loopId) : null;
  const replay = (state: LoopState<C, B>): LoopEventResult<C, B> => ({
    loop_id: state.loop_id,
    created,
    replayed: true,
    ball: state.ball,
    counterparty_class: state.counterparty_class,
    state_revision: state.attachment_revision,
  });
  // Test each predecessor before deriving its successor. Even after an id falls
  // out of the bounded history, older and equal-time events belong to that loop.
  for (let hop = 0; previousState; hop += 1) {
    if (stateHasRecord(previousState, input.recordId)) {
      return replay(previousState);
    }
    if (previousState.state !== "closed") {
      break;
    }
    if (input.occurredAt <= previousState.last_event_at) {
      return replay(previousState);
    }
    if (hop >= MAX_SUCCESSOR_HOPS) {
      throw nonRetryableLoopError(
        `loop ${loopId} and ${MAX_SUCCESSOR_HOPS} successors are all closed; refusing to write into a closed loop`,
      );
    }
    loopId = profile.successorLoopId(identity, loopId);
    loop = await readLoopRow(invoke, loopId);
    previousState = loop ? await readLoopState(invoke, profile, loopId) : null;
  }
  requireOpenLoop(loop, previousState);
  // The Observation the graph accepts as the loop's basis: written first, replay-safe.
  const observation = await acceptLoopObservation(invoke, profile, {
    loopId,
    recordId: input.recordId,
    payloadSha256: input.payloadSha256,
    platform: input.platform,
    direction: input.direction,
    mailbox: input.mailbox,
    threadId: input.threadId,
    counterpartyEmail: input.participantEmail.toLowerCase().trim(),
    counterpartyClass,
    counterpartyEntityId: input.counterpartyEntityId,
    actorEntityId: input.agentEntityId,
    subject: subject.slice(0, profile.subjectDisplayLimit),
    occurredAt: input.occurredAt,
    event: loop ? input.direction : "opened",
    ball,
    observationKey: `${loopId}:observation:${input.recordId}`,
  });
  if (!loop) {
    const initiator =
      input.direction === "inbound" ? input.counterpartyEntityId : input.agentEntityId;
    try {
      await invoke("loops.create", {
        id: loopId,
        loop_category: counterpartyClass,
        expected_contribution_summary: `${ball === "us" ? profile.organization : "The counterparty"} owes the next move on "${subject.slice(0, 120)}"`,
        opened_at: input.occurredAt,
        relationships: [
          relationship("initiated_by", "initiator", "required_one", "nex.entity", initiator),
          relationship(
            "participant",
            "participant",
            "required_many",
            "nex.entity",
            input.counterpartyEntityId,
          ),
          relationship(
            "participant",
            "participant",
            "required_many",
            "nex.entity",
            input.agentEntityId,
          ),
          relationship(
            "expected_contributor",
            "expected_contributor",
            "required_many",
            "nex.entity",
            input.counterpartyEntityId,
          ),
          relationship(
            "expected_contributor",
            "expected_contributor",
            "required_many",
            "nex.entity",
            input.agentEntityId,
          ),
          relationship(
            "evidence_record",
            "evidence_record",
            "required_many",
            "nex.record",
            input.recordId,
          ),
        ],
        basis: observation,
        idempotency_key: `${loopId}:create`,
        privacy_class: "internal",
      });
      created = true;
    } catch (error) {
      // Another event opened it first, or this is the opening record replayed; anything else
      // is this run's failure and is reported as such, never masked as a missing loop.
      if (!isAlreadyPresent(error) && !isIdempotencyConflict(error)) {
        throw new Error(`loops.create ${loopId}: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    }
    loop = await readLoopRow(invoke, loopId);
    if (!loop) {
      throw new Error(`loop ${loopId} is absent after loops.create reported it present`);
    }
  }

  let evidenceAsserted = created;
  for (let attempt = 1; attempt <= LOOP_STATE_WRITE_ATTEMPTS; attempt += 1) {
    const previous = await readLoopState(invoke, profile, loopId);
    if (previous && stateHasRecord(previous, input.recordId)) {
      return replay(previous);
    }
    requireOpenLoop(loop, previous);
    if (!evidenceAsserted) {
      // The loop existed before this record: attach the record as evidence. The opening record's
      // relationship was written by loops.create, so replaying that record after a partial write
      // (loop there, state missing) answers with a stale assertion revision: present, not failed.
      try {
        await invoke("graph.relationships.assert", {
          subject_class: "nex.loop",
          subject_id: loopId,
          subject_revision: loop.revision,
          relationship: relationship(
            "evidence_record",
            "evidence_record",
            "required_many",
            "nex.record",
            input.recordId,
          ),
          expected_assertion_revision: null,
          basis,
          idempotency_key: `${loopId}:evidence:${input.recordId}`,
        });
      } catch (error) {
        // A duplicate assertion is a replay. A stale *subject* means the
        // loop itself moved and cannot acknowledge this evidence.
        if (!/relationship assertion revision stale/iu.test(errorMessage(error))) {
          throw new Error(`Loop evidence was not confirmed: ${errorMessage(error)}`, {
            cause: error,
          });
        }
      }
      evidenceAsserted = true;
    }
    const next = mergeLoopEvent(profile, previous, input, counterpartyClass, loopId);
    try {
      const stateRevision = await writeLoopState(invoke, profile, {
        state: next,
        basis,
        evidenceRecordId: input.recordId,
        idempotencyKey: `${loopId}:state:${input.recordId}`,
      });
      return {
        loop_id: loopId,
        created,
        replayed: false,
        ball: next.ball,
        counterparty_class: next.counterparty_class,
        state_revision: stateRevision,
      };
    } catch (error) {
      // A concurrent writer moved the facet (or our own earlier attempt landed and its answer was
      // lost): the next pass re-reads, and either finds this record or folds it into fresh state.
      if (!isRevisionConflict(error) && !isAlreadyPresent(error) && !isIdempotencyConflict(error)) {
        throw error;
      }
    }
  }
  throw new Error(
    `loop ${loopId} state write for ${input.recordId} lost ${LOOP_STATE_WRITE_ATTEMPTS} races`,
  );
}

export type LoopStatePatch<C extends string = string, B extends string = string> = {
  ball?: "us" | "them" | B;
  counterparty_class?: C;
  last_triage?: string | null;
  last_triage_raw?: string | null;
  last_investigation_run_id?: string | null;
  order_refs?: readonly string[];
  hold_refs?: readonly string[];
};

/**
 * Record what a turn learned on the loop: the triage, the refined counterparty class, order refs,
 * and any escalation. Idempotent per run.
 */
export async function updateLoopState<C extends string, B extends string>(
  ctx: Pick<JobScriptContext, "invoke">,
  profile: OperationsLoopProfile<C, B>,
  params: {
    loopId: string;
    agentEntityId: string;
    patch: LoopStatePatch<C, B>;
    evidenceRecordId: string;
    idempotencyKey: string;
  },
): Promise<LoopState<C, B> | null> {
  const invoke = ctx.invoke;
  const basis = await ensureLoopBasis(invoke, profile, params.agentEntityId);
  const patch = params.patch;
  if (patch.ball !== undefined && !profile.ballValues.includes(patch.ball)) {
    throw nonRetryableLoopError("Invalid loop assignee");
  }
  for (let attempt = 1; attempt <= LOOP_STATE_WRITE_ATTEMPTS; attempt += 1) {
    const previous = await readLoopState(invoke, profile, params.loopId);
    if (!previous) {
      return null;
    }
    if (
      patch.last_investigation_run_id &&
      previous.last_investigation_run_id === patch.last_investigation_run_id
    ) {
      // This run's turn is already on the loop (a replayed attempt): nothing to write.
      return previous;
    }
    requireOpenLoop(null, previous);
    const next: LoopState<C, B> = {
      ...previous,
      ...(patch.ball ? { ball: patch.ball } : {}),
      ...(patch.counterparty_class ? { counterparty_class: patch.counterparty_class } : {}),
      ...(patch.last_triage !== undefined ? { last_triage: patch.last_triage } : {}),
      ...(patch.last_triage_raw !== undefined ? { last_triage_raw: patch.last_triage_raw } : {}),
      ...(patch.last_investigation_run_id !== undefined
        ? { last_investigation_run_id: patch.last_investigation_run_id }
        : {}),
      order_refs: unique([...previous.order_refs, ...(patch.order_refs ?? [])]),
      hold_refs: unique([...previous.hold_refs, ...(patch.hold_refs ?? [])]),
    };
    try {
      const revision = await writeLoopState(invoke, profile, {
        state: next,
        basis,
        evidenceRecordId: params.evidenceRecordId,
        idempotencyKey: params.idempotencyKey,
      });
      return { ...next, attachment_revision: revision };
    } catch (error) {
      if (!isRevisionConflict(error) && !isAlreadyPresent(error) && !isIdempotencyConflict(error)) {
        throw error;
      }
    }
  }
  throw new Error(
    `loop ${params.loopId} state write for ${params.idempotencyKey} lost ${LOOP_STATE_WRITE_ATTEMPTS} races`,
  );
}
