import { canonicalJsonString } from "./canonical-json.js";
import { sha256 } from "./mail-evidence.js";

export const LOOP_EVENT_VALUES = ["opened", "inbound", "outbound", "turn"] as const;
export type LoopEvent = (typeof LOOP_EVENT_VALUES)[number];

/** The sealed-set definition every loop event's evidence is written under. */
export const LOOP_EVIDENCE_SET_DEFINITION_ID = "evidence_set_v1";

export type LoopStateAttribute = {
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
};

/** Profiles choose which references identify the conversation. */
export type LoopIdentityInput = {
  participantEmail: string;
  subject: unknown;
  counterpartyEntityId?: string;
  identity?: Readonly<Record<string, string>>;
};

/** What one operations agent brings to the shared loop machinery. */
export type OperationsLoopProfile<C extends string = string, B extends string = string> = {
  organization: string;
  ballValues: readonly ["us", "them", ...B[]];
  isAutomaticOutbound: (message: { direction: string; subject: unknown }) => boolean;
  /** The evidence domain, the facet domain scope and the Observation head-key prefix. */
  domain: string;
  ownerPackage: string;
  policyVersion: string;
  policyRef: string;
  policyReason: string;
  /** Prefix of the governed-configuration receipt id; the actor is appended per receipt. */
  configurationReceiptIdPrefix: string;
  stateFacet: {
    id: string;
    version: number;
    slot: string;
    name: string;
    attributes: ReadonlyArray<LoopStateAttribute>;
  };
  evidence: {
    messageFactProfileId: string;
    eventObservationProfileId: string;
    profileVersion: string;
    resolverId: string;
    resolverVersion: string;
    observationSubjectType: string;
    /** Root of the idempotency keys of the evidence written per record on a loop. */
    keyRoot: string;
    episodeTitlePrefix: string;
    episodePurpose: string;
    factDescription: string;
    observationDescription: string;
  };
  counterpartyClasses: readonly C[];
  /** The class a state row falls back to when its stored value is not in the vocabulary. */
  defaultCounterpartyClass: C;
  counterpartyClassForEmail: (email: string | null | undefined) => C;
  /** The loop identity: one loop per counterparty and subject (customer), or per supplier, canonical subject and topic (supply). */
  loopId: (input: LoopIdentityInput) => string;
  /** The successor's identity once a loop was closed: deterministic, salted with the closed id. */
  successorLoopId: (input: LoopIdentityInput, closedLoopId: string) => string;
  /** The subject kept on the state for display; the loop key hashes the whole subject. */
  subjectDisplayLimit: number;
  /** Record ids kept on the state for replay detection whatever order events arrive in. */
  eventRecordHistory: number;
};

export function isProfileCounterpartyClass<C extends string>(
  profile: Pick<OperationsLoopProfile<C>, "counterpartyClasses">,
  value: unknown,
): value is C {
  return (
    typeof value === "string" && (profile.counterpartyClasses as readonly string[]).includes(value)
  );
}

export function emailDomain(email: string | null | undefined): string {
  const at = (email ?? "").toLowerCase().trim().lastIndexOf("@");
  return at >= 0
    ? (email ?? "")
        .toLowerCase()
        .trim()
        .slice(at + 1)
    : "";
}

/**
 * The Entity that stands for us on every loop (initiator of our sends, participant, actor of the
 * governed-configuration basis). The Core Graph accepts identifiers matching
 * /^[a-z][a-z0-9._:-]{1,255}$/ and resolves nex.entity subjects from the entity table; the agent
 * Entity minted by entities.create is a bare UUID that can start with a digit (production's does),
 * so the operator script observes a contact for the agent (an entity_observed_… id) and writes it
 * into the job configs as loop_actor_entity_id. agent_entity_id stays the session's identity.
 */
export function loopActorEntityId(config: Record<string, unknown>): string {
  const explicit =
    typeof config.loop_actor_entity_id === "string" ? config.loop_actor_entity_id.trim() : "";
  const agent = typeof config.agent_entity_id === "string" ? config.agent_entity_id.trim() : "";
  return explicit || agent;
}

/**
 * Subject normalised the way the 2026-09-14 roundup audit merged threads across mailboxes: every
 * reply and forward prefix stripped however many there are, whitespace folded, never truncated
 * (two subjects that differ only after sixty characters are two loops).
 */
export function normalizeLoopSubject(subject: unknown): string {
  let text = typeof subject === "string" ? subject.trim().toLowerCase() : "";
  for (;;) {
    const stripped = text.replace(/^(?:re|fwd?|fw|aw|wg)\s*(?:\[\d+\])?\s*:\s*/u, "");
    if (stripped === text) {
      break;
    }
    text = stripped;
  }
  return text.replaceAll(/\s+/gu, " ").trim();
}

/** A loop id from its identity key: `loop_` and the first forty hex digits of the key's digest. */
export function loopIdForKey(key: string): string {
  const digest = sha256(key);
  return `loop_${digest.slice(0, 40)}`;
}

/** The message Fact profile's schema for a profile's counterparty vocabulary. */
export function loopMessageFactSchema<C extends string>(
  profile: Pick<OperationsLoopProfile<C>, "counterpartyClasses">,
) {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "record_id",
      "direction",
      "platform",
      "counterparty_email",
      "counterparty_class",
      "subject",
      "occurred_at",
    ],
    properties: {
      record_id: { type: "string", minLength: 1 },
      direction: { type: "string", enum: ["inbound", "outbound"] },
      platform: { type: "string", minLength: 1 },
      mailbox: { type: ["string", "null"] },
      thread_id: { type: ["string", "null"] },
      counterparty_email: { type: "string", minLength: 1 },
      counterparty_class: {
        type: "string",
        enum: [...profile.counterpartyClasses],
      },
      subject: { type: "string" },
      occurred_at: { type: "integer", minimum: 0 },
    },
  } as const;
}

/** The loop-event Observation profile's schema for a profile's counterparty vocabulary. */
export function loopEventObservationSchema<C extends string>(
  profile: Pick<OperationsLoopProfile<C>, "counterpartyClasses" | "ballValues">,
) {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "loop_id",
      "event",
      "record_id",
      "direction",
      "counterparty_email",
      "counterparty_class",
      "subject",
      "occurred_at",
      "ball",
    ],
    properties: {
      loop_id: { type: "string", minLength: 1 },
      event: { type: "string", enum: [...LOOP_EVENT_VALUES] },
      record_id: { type: "string", minLength: 1 },
      direction: { type: "string", enum: ["inbound", "outbound"] },
      counterparty_email: { type: "string", minLength: 1 },
      counterparty_class: {
        type: "string",
        enum: [...profile.counterpartyClasses],
      },
      subject: { type: "string" },
      occurred_at: { type: "integer", minimum: 0 },
      ball: { type: "string", enum: [...profile.ballValues] },
      run_id: { type: ["string", "null"] },
      triage: { type: ["string", "null"] },
    },
  } as const;
}

/** One digest over both profiles and the resolver: the sealed sets and the profiles cite it. */
export function loopEvidenceSourceManifestSha256(
  profile: Pick<
    OperationsLoopProfile,
    "domain" | "evidence" | "policyRef" | "counterpartyClasses" | "ballValues"
  >,
): string {
  return sha256(
    canonicalJsonString({
      domain: profile.domain,
      fact: {
        id: profile.evidence.messageFactProfileId,
        version: profile.evidence.profileVersion,
        schema: loopMessageFactSchema(profile),
      },
      observation: {
        id: profile.evidence.eventObservationProfileId,
        version: profile.evidence.profileVersion,
        schema: loopEventObservationSchema(profile),
      },
      resolver: {
        id: profile.evidence.resolverId,
        version: profile.evidence.resolverVersion,
        policy: profile.policyRef,
      },
    }),
  );
}

/** The two evidence profiles an operator script registers (memory.evidence.profiles.register). */
export function loopEvidenceProfiles(
  profile: Pick<
    OperationsLoopProfile,
    "domain" | "evidence" | "policyRef" | "counterpartyClasses" | "ballValues" | "ownerPackage"
  >,
): Array<Record<string, unknown>> {
  const manifest = loopEvidenceSourceManifestSha256(profile);
  return [
    {
      profileId: profile.evidence.messageFactProfileId,
      profileVersion: profile.evidence.profileVersion,
      elementType: "fact",
      schema: loopMessageFactSchema(profile),
      ownerPackage: profile.ownerPackage,
      sourceManifestSha256: manifest,
      compatibility: {
        compatibility_mode: "initial",
        previous_profile_version: null,
      },
      description: profile.evidence.factDescription,
    },
    {
      profileId: profile.evidence.eventObservationProfileId,
      profileVersion: profile.evidence.profileVersion,
      elementType: "observation",
      schema: loopEventObservationSchema(profile),
      ownerPackage: profile.ownerPackage,
      sourceManifestSha256: manifest,
      compatibility: {
        compatibility_mode: "initial",
        previous_profile_version: null,
      },
      description: profile.evidence.observationDescription,
    },
  ];
}

/** The loop's Observation head: every message and turn advances it. */
export function loopHeadKey(
  profile: Pick<OperationsLoopProfile, "domain">,
  loopId: string,
): string {
  return `${profile.domain}\nloop\n${loopId}`;
}

/** Idempotency keys of the evidence written for one record on one loop; the Fact id follows the memory ledger's rule (fact_<sha256(key)>). */
export function loopEvidenceKeys(
  profile: Pick<OperationsLoopProfile, "evidence" | "policyVersion">,
  loopId: string,
  recordId: string,
): { episode: string; fact: string; set: string; factId: string } {
  const root = `${profile.evidence.keyRoot}:${profile.policyVersion}:${loopId}:${recordId}`;
  const fact = `${root}:fact`;
  return {
    episode: `${root}:episode`,
    fact,
    set: `${root}:set`,
    factId: `fact_${sha256(fact)}`,
  };
}

/**
 * One governed-configuration receipt per policy version AND actor: the Core Graph verifies every
 * basis against the receipt row (actor, policy, reason, hash), so an id shared across actors
 * fails every later basis ("configuration receipt does not match"; production 2026-09-15 04:09Z,
 * where the first row had been registered under the session agent's UUID).
 */
export function loopConfigurationReceiptId(
  profile: Pick<OperationsLoopProfile, "configurationReceiptIdPrefix">,
  actorEntityId: string,
): string {
  return `${profile.configurationReceiptIdPrefix}_${actorEntityId.replaceAll(/[^0-9a-z]/giu, "_").toLowerCase()}`;
}

/** The governed-configuration receipt the loop writes cite; its hash is over this exact body. */
export function loopConfigurationReceipt(
  profile: Pick<
    OperationsLoopProfile,
    "configurationReceiptIdPrefix" | "policyRef" | "policyReason"
  >,
  actorEntityId: string,
): { id: string; sha256: string; body: Record<string, unknown> } {
  const id = loopConfigurationReceiptId(profile, actorEntityId);
  const body = {
    id,
    actor_entity_id: actorEntityId,
    policy_ref: profile.policyRef,
    reason: profile.policyReason,
  };
  return { id, sha256: sha256(canonicalJsonString(body)), body };
}
