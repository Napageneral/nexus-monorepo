import { MOONSLEEP_LOOP_POLICY } from "./moonsleep-loop-policy.js";
import {
  emailDomain,
  loopActorEntityId,
  loopConfigurationReceipt,
  loopConfigurationReceiptId,
  loopEventObservationSchema,
  loopEvidenceKeys,
  loopEvidenceProfiles,
  loopEvidenceSourceManifestSha256,
  loopHeadKey,
  loopIdForKey,
  loopMessageFactSchema,
  LOOP_EVENT_VALUES as MOONSLEEP_LOOP_EVENT_VALUES,
  LOOP_EVIDENCE_SET_DEFINITION_ID as MOONSLEEP_LOOP_EVIDENCE_SET_DEFINITION_ID,
  normalizeLoopSubject,
  type LoopEvent as MoonSleepLoopEvent,
  type OperationsLoopProfile,
} from "./operations-loops-contract.js";

/**
 * Loops are the deterministic state of Customer Operations (Tyler, 2026-09-15): one open
 * `nex.loop` per counterparty thread, opened by any inbound that is not provable noise, whoever
 * sends it, with the ball (who owes the next move) and the evidence records on it. The loop
 * object's payload is immutable until it closes; the moving state lives in one facet attachment
 * (`MOONSLEEP_LOOP_STATE_FACET_ID`) and the evidence trail in relationship assertions.
 *
 * The mechanics are the shared operations substrate (operations-loops*.ts); this file
 * is the Customer Operations profile and the customer-only vocabulary (counterparty classes by
 * address, the triage enum). Every constant below is the value the substrate derives for this
 * profile, kept under its original name so callers and receipts never change.
 */
export const MOONSLEEP_LOOP_POLICY_VERSION = "2026-09-15.1";
export const MOONSLEEP_LOOP_POLICY_REF = "moonsleep.customer_operations.loops.v1";
export const MOONSLEEP_LOOP_POLICY_REASON =
  "Customer Operations intake policy: every inbound that is not provable noise opens or updates a loop; our sends flip the ball; the investigation records triage and commitments (Tyler, 2026-09-15).";
export const MOONSLEEP_LOOP_CONFIGURATION_RECEIPT_ID_PREFIX = `cfgrcpt_moonsleep_customer_operations_loops_${MOONSLEEP_LOOP_POLICY_VERSION.replaceAll(/[^0-9a-z]/giu, "_")}`;

export const MOONSLEEP_LOOP_STATE_FACET_ID = "moonsleep.customer_operations.loop_state";
export const MOONSLEEP_LOOP_STATE_FACET_VERSION = 1;
export const MOONSLEEP_LOOP_STATE_DOMAIN_SCOPE = "moonsleep.customer_operations";
export const MOONSLEEP_LOOP_STATE_SLOT = "state";
export const MOONSLEEP_LOOP_OWNER_PACKAGE = "moonsleep-customer-operations";

/** Our side of every loop (see the substrate: the observed contact of the agent, never its UUID). */
export const moonSleepLoopActorEntityId = loopActorEntityId;

/** Who is on the other side of a loop. The intake assigns it from the address; the investigation may refine it. */
export const MOONSLEEP_COUNTERPARTY_CLASSES = [
  "customer",
  "partner",
  "carrier",
  "supplier",
  "prospect",
  "misdirected",
  "unknown",
] as const;
export type MoonSleepCounterpartyClass = (typeof MOONSLEEP_COUNTERPARTY_CLASSES)[number];

/** Who owes the next move on a loop. */
export const MOONSLEEP_LOOP_BALL_VALUES = MOONSLEEP_LOOP_POLICY.ballValues;
export type MoonSleepLoopBall = (typeof MOONSLEEP_LOOP_BALL_VALUES)[number];
export { MOONSLEEP_LOOP_EVENT_VALUES };
export type { MoonSleepLoopEvent };

/**
 * Loops and Commitments open only on an accepted Observation (core-graph-validation:
 * validateCreateBasis), so every loop event is written through the memory evidence pipeline first:
 * one Episode over the message Record, one profiled Fact, one sealed set, one profiled Observation
 * on the loop's head, whose commit receipt is the basis. The profiles below are registered by the
 * operator script (memory.evidence.profiles.register) with initial compatibility.
 */
export const MOONSLEEP_LOOP_EVIDENCE_DOMAIN = "moonsleep.customer_operations";
export { MOONSLEEP_LOOP_EVIDENCE_SET_DEFINITION_ID };
export const MOONSLEEP_LOOP_MESSAGE_FACT_PROFILE_ID = "moonsleep.customer_operations.message_fact";
export const MOONSLEEP_LOOP_EVENT_OBSERVATION_PROFILE_ID =
  "moonsleep.customer_operations.loop_event";
export const MOONSLEEP_LOOP_EVIDENCE_PROFILE_VERSION = "1.0.0";
export const MOONSLEEP_LOOP_RESOLVER_ID = "moonsleep.customer_operations.loop_resolver";
export const MOONSLEEP_LOOP_RESOLVER_VERSION = "1.0.0";
export const MOONSLEEP_LOOP_OBSERVATION_SUBJECT_TYPE = "moonsleep.customer_operations.loop";

/** The subject kept on the loop state for display; the loop key hashes the whole subject. */
export const MOONSLEEP_LOOP_SUBJECT_DISPLAY_LIMIT = 200;
/** Record ids kept on the state for replay detection whatever order events arrive in. */
export const MOONSLEEP_LOOP_EVENT_RECORD_HISTORY = 50;

export const MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT = "moonsleep_counterparty_domains_v1";

export type MoonSleepCounterpartyDomains = {
  partner: ReadonlySet<string>;
  supplier: ReadonlySet<string>;
  carrier: ReadonlySet<string>;
};

const COUNTERPARTY_DOMAINS_MAX_PER_CLASS = 500;
const COUNTERPARTY_DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

function readCounterpartyDomainSet(value: unknown): ReadonlySet<string> | null {
  if (!Array.isArray(value) || value.length > COUNTERPARTY_DOMAINS_MAX_PER_CLASS) {
    return null;
  }
  const domains = new Set<string>();
  for (const entry of value) {
    if (
      typeof entry !== "string" ||
      entry !== entry.toLowerCase() ||
      !COUNTERPARTY_DOMAIN_PATTERN.test(entry)
    ) {
      return null;
    }
    domains.add(entry);
  }
  return domains;
}

export function moonSleepCounterpartyDomains(config: unknown): MoonSleepCounterpartyDomains | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return null;
  }
  const raw = (config as Record<string, unknown>).counterparty_domains;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record.contract !== MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT) {
    return null;
  }
  const partner = readCounterpartyDomainSet(record.partner);
  const supplier = readCounterpartyDomainSet(record.supplier);
  const carrier = readCounterpartyDomainSet(record.carrier);
  if (!partner || !supplier || !carrier) {
    return null;
  }
  return { partner, supplier, carrier };
}

/** Carrier floor: most carriers are not in the People & Access directory yet. */
const CARRIER_DOMAINS: ReadonlySet<string> = new Set([
  "ups.com",
  "usps.com",
  "fedex.com",
  "wwex.com",
  "speedship.com",
  "shipstation.com",
  "shipengine.com",
  "dhl.com",
]);

export { emailDomain };

/** Our own mail domains: a sender here is never a counterparty. */
export const MOONSLEEP_INTERNAL_MAIL_DOMAINS = ["moonsleep.co", "intent-systems.com"] as const;
export function isMoonSleepInternalEmail(email: string | null): boolean {
  const domain = (email ?? "").toLowerCase().split("@")[1] ?? "";
  return MOONSLEEP_INTERNAL_MAIL_DOMAINS.some(
    (ours) => domain === ours || domain.endsWith(`.${ours}`),
  );
}

function matchesDomain(domain: string, set: ReadonlySet<string>): boolean {
  const labels = domain.split(".");
  for (let i = 0; i <= labels.length - 2; i += 1) {
    if (set.has(labels.slice(i).join("."))) {
      return true;
    }
  }
  return false;
}

/**
 * The address decides partner, supplier and carrier; everyone else is a customer until the
 * investigation says prospect or misdirected. Partner and supplier domains come from the People &
 * Access organizations' domains, written into the intake job's config by the operator's `register`
 * (and carrier domains extend the built-in carrier floor). Never a sender-based exclusion: a
 * stranger opens a loop like anyone else (Tyler, 2026-09-07: "always capture loops").
 */
export function counterpartyClassForEmail(
  email: string | null | undefined,
  domains: MoonSleepCounterpartyDomains | null = null,
): MoonSleepCounterpartyClass {
  const domain = emailDomain(email);
  if (!domain) {
    return "unknown";
  }
  if (domains && matchesDomain(domain, domains.partner)) {
    return "partner";
  }
  if (domains && matchesDomain(domain, domains.supplier)) {
    return "supplier";
  }
  if (
    matchesDomain(domain, CARRIER_DOMAINS) ||
    Boolean(domains && matchesDomain(domain, domains.carrier))
  ) {
    return "carrier";
  }
  return "customer";
}

export function isMoonSleepCounterpartyClass(value: unknown): value is MoonSleepCounterpartyClass {
  return (
    typeof value === "string" &&
    (MOONSLEEP_COUNTERPARTY_CLASSES as readonly string[]).includes(value)
  );
}

/**
 * Subject normalised the way the 2026-09-14 roundup audit merged threads across mailboxes: every
 * reply and forward prefix stripped however many there are, whitespace folded, never truncated
 * (two subjects that differ only after sixty characters are two loops).
 */
export const normalizeMoonSleepLoopSubject = normalizeLoopSubject;

/**
 * One loop per counterparty and subject. Thread ids differ per mailbox (a Casey-only thread and
 * the tyler@ thread of the same conversation have different Gmail ids), so the key is the address
 * plus the normalised subject, which is how the roundup audit merged them.
 */
export function moonSleepLoopId(input: { participantEmail: string; subject: unknown }): string {
  const email = input.participantEmail.toLowerCase().trim();
  const subject = normalizeMoonSleepLoopSubject(input.subject);
  return loopIdForKey(`${email}|${subject}`);
}

/** The state facet's attribute contract: every value the roundup page and the Situation read. */
export const MOONSLEEP_LOOP_STATE_ATTRIBUTES: ReadonlyArray<{
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
}> = [
  { property_id: "counterparty_class", value_type: "string", required: true },
  { property_id: "counterparty_email", value_type: "string", required: true },
  {
    property_id: "counterparty_entity_id",
    value_type: "string",
    required: true,
  },
  { property_id: "subject", value_type: "string", required: true },
  { property_id: "ball", value_type: "string", required: true },
  { property_id: "state", value_type: "string", required: true },
  { property_id: "opened_at", value_type: "number", required: true },
  { property_id: "last_event_at", value_type: "number", required: true },
  { property_id: "last_event_record_id", value_type: "string", required: true },
  { property_id: "last_inbound_at", value_type: "number", required: false },
  { property_id: "last_outbound_at", value_type: "number", required: false },
  { property_id: "inbound_count", value_type: "number", required: true },
  { property_id: "outbound_count", value_type: "number", required: true },
  { property_id: "mailboxes_json", value_type: "string", required: true },
  { property_id: "thread_ids_json", value_type: "string", required: true },
  {
    property_id: "event_record_ids_json",
    value_type: "string",
    required: true,
  },
  { property_id: "order_refs_json", value_type: "string", required: true },
  { property_id: "hold_refs_json", value_type: "string", required: true },
  { property_id: "last_triage", value_type: "string", required: false },
  { property_id: "last_triage_raw", value_type: "string", required: false },
  {
    property_id: "last_investigation_run_id",
    value_type: "string",
    required: false,
  },
  { property_id: "waiting_since", value_type: "number", required: false },
  { property_id: "policy_version", value_type: "string", required: true },
];

/** The Customer Operations agent's loop profile: what the shared substrate is parametrized with. */
export const MOONSLEEP_CUSTOMER_LOOP_PROFILE: OperationsLoopProfile<
  MoonSleepCounterpartyClass,
  MoonSleepLoopBall
> = {
  ...MOONSLEEP_LOOP_POLICY,
  domain: MOONSLEEP_LOOP_EVIDENCE_DOMAIN,
  ownerPackage: MOONSLEEP_LOOP_OWNER_PACKAGE,
  policyVersion: MOONSLEEP_LOOP_POLICY_VERSION,
  policyRef: MOONSLEEP_LOOP_POLICY_REF,
  policyReason: MOONSLEEP_LOOP_POLICY_REASON,
  configurationReceiptIdPrefix: MOONSLEEP_LOOP_CONFIGURATION_RECEIPT_ID_PREFIX,
  stateFacet: {
    id: MOONSLEEP_LOOP_STATE_FACET_ID,
    version: MOONSLEEP_LOOP_STATE_FACET_VERSION,
    slot: MOONSLEEP_LOOP_STATE_SLOT,
    name: "Customer Operations loop state",
    attributes: MOONSLEEP_LOOP_STATE_ATTRIBUTES,
  },
  evidence: {
    messageFactProfileId: MOONSLEEP_LOOP_MESSAGE_FACT_PROFILE_ID,
    eventObservationProfileId: MOONSLEEP_LOOP_EVENT_OBSERVATION_PROFILE_ID,
    profileVersion: MOONSLEEP_LOOP_EVIDENCE_PROFILE_VERSION,
    resolverId: MOONSLEEP_LOOP_RESOLVER_ID,
    resolverVersion: MOONSLEEP_LOOP_RESOLVER_VERSION,
    observationSubjectType: MOONSLEEP_LOOP_OBSERVATION_SUBJECT_TYPE,
    keyRoot: "moonsleep:customer-loops",
    episodeTitlePrefix: "Customer Operations message",
    episodePurpose: "Customer Operations loop evidence: one message, whoever sent it.",
    factDescription: "One customer, partner, carrier or supplier message as the intake saw it.",
    observationDescription:
      "One event on a Customer Operations loop: opened, inbound, outbound, or an investigation turn.",
  },
  counterpartyClasses: MOONSLEEP_COUNTERPARTY_CLASSES,
  defaultCounterpartyClass: "unknown",
  counterpartyClassForEmail,
  loopId: moonSleepLoopId,
  successorLoopId: (input, closedLoopId) =>
    moonSleepLoopId({
      participantEmail: input.participantEmail,
      subject: `${typeof input.subject === "string" ? input.subject.trim() : ""} [successor of ${closedLoopId}]`,
    }),
  subjectDisplayLimit: MOONSLEEP_LOOP_SUBJECT_DISPLAY_LIMIT,
  eventRecordHistory: MOONSLEEP_LOOP_EVENT_RECORD_HISTORY,
};

/**
 * One governed-configuration receipt per policy version AND actor: the Core Graph verifies every
 * basis against the receipt row (actor, policy, reason, hash), so an id shared across actors
 * fails every later basis ("configuration receipt does not match"; production 2026-09-15 04:09Z,
 * where the first row had been registered under the session agent's UUID).
 */
export function moonSleepLoopConfigurationReceiptId(actorEntityId: string): string {
  return loopConfigurationReceiptId(MOONSLEEP_CUSTOMER_LOOP_PROFILE, actorEntityId);
}

export const MOONSLEEP_LOOP_MESSAGE_FACT_SCHEMA = loopMessageFactSchema(
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
);

export const MOONSLEEP_LOOP_EVENT_OBSERVATION_SCHEMA = loopEventObservationSchema(
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
);

/** One digest over both profiles and the resolver: the sealed sets and the profiles cite it. */
export const MOONSLEEP_LOOP_EVIDENCE_SOURCE_MANIFEST_SHA256 = loopEvidenceSourceManifestSha256(
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
);

/** The two profiles the operator script registers (memory.evidence.profiles.register). */
export function moonSleepLoopEvidenceProfiles(): Array<Record<string, unknown>> {
  return loopEvidenceProfiles(MOONSLEEP_CUSTOMER_LOOP_PROFILE);
}

/** The loop's Observation head: every message and turn advances it. */
export function moonSleepLoopHeadKey(loopId: string): string {
  return loopHeadKey(MOONSLEEP_CUSTOMER_LOOP_PROFILE, loopId);
}

/** Idempotency keys of the evidence written for one record on one loop; the Fact id follows the memory ledger's rule (fact_<sha256(key)>). */
export function moonSleepLoopEvidenceKeys(
  loopId: string,
  recordId: string,
): { episode: string; fact: string; set: string; factId: string } {
  return loopEvidenceKeys(MOONSLEEP_CUSTOMER_LOOP_PROFILE, loopId, recordId);
}

/** The governed-configuration receipt the loop writes cite; its hash is over this exact body. */
export function moonSleepLoopConfigurationReceipt(actorEntityId: string): {
  id: string;
  sha256: string;
  body: Record<string, unknown>;
} {
  return loopConfigurationReceipt(MOONSLEEP_CUSTOMER_LOOP_PROFILE, actorEntityId);
}

/**
 * The fixed triage vocabulary. The investigation prompt lists it; the envelope parser normalises
 * to it (the free-text field produced fourteen spellings of "acknowledgment only" in one week).
 */
export const MOONSLEEP_TRIAGE_VALUES = [
  // customer
  "cancel_request",
  "refund_request",
  "colour_swap",
  "address_change",
  "ship_later",
  "duplicate_order",
  "timing_question",
  "where_is_my_order",
  "replacement_or_damage",
  "return_request",
  "fill_request",
  "pre_purchase_question",
  "review_or_feedback",
  "thanks_or_acknowledgment",
  "other_customer",
  // partner (nodes)
  "partner_pull_answer",
  "partner_stock_or_delay",
  "partner_label_problem",
  "partner_count_or_receipt",
  "partner_money_or_relationship",
  "other_partner",
  // carrier
  "carrier_claim_update",
  "carrier_document_request",
  "carrier_tracer_or_rts",
  "other_carrier",
  // supplier
  "supplier_production",
  "supplier_shipping",
  "supplier_money",
  "other_supplier",
  // everyone else
  "prospect",
  "misdirected",
  "automated_or_noise",
  "other_unclassified",
] as const;
export type MoonSleepTriage = (typeof MOONSLEEP_TRIAGE_VALUES)[number];
const TRIAGE_SET: ReadonlySet<string> = new Set(MOONSLEEP_TRIAGE_VALUES);

/** Triage values that place a review hold when no live label exists (phase C; recorded now, no effect yet). */
export const MOONSLEEP_HOLD_WORTHY_TRIAGE: ReadonlySet<MoonSleepTriage> = new Set([
  "cancel_request",
  "refund_request",
  "colour_swap",
  "address_change",
  "ship_later",
  "duplicate_order",
]);

const TRIAGE_ALIASES: ReadonlyArray<[RegExp, MoonSleepTriage]> = [
  [
    /acknowledg|no[_ ]reply[_ ]needed|no[_ ]response|no[_ ]action|thanks/iu,
    "thanks_or_acknowledgment",
  ],
  [/automat|noise|notification|newsletter|spam|marketing/iu, "automated_or_noise"],
  [/cancel/iu, "cancel_request"],
  [/refund/iu, "refund_request"],
  [/swap|colou?r[_ ]change/iu, "colour_swap"],
  [/address/iu, "address_change"],
  [/hold|ship[_ ]later|travel/iu, "ship_later"],
  [/duplicate/iu, "duplicate_order"],
  [/timing|eta|estimate|when/iu, "timing_question"],
  [/where|status|tracking/iu, "where_is_my_order"],
  [/replace|damage|defect|pilling|zipper|wrong[_ ]item|missing/iu, "replacement_or_damage"],
  [/return|donat/iu, "return_request"],
  [/fill/iu, "fill_request"],
  [/pre[_ -]?purchase|product[_ ]question|question/iu, "pre_purchase_question"],
  [/review|feedback/iu, "review_or_feedback"],
  [/pull/iu, "partner_pull_answer"],
  [/claim/iu, "carrier_claim_update"],
  [/tracer|rts|return[_ ]to[_ ]sender/iu, "carrier_tracer_or_rts"],
  [/escalat|operational|decision|evidence/iu, "other_customer"],
];

/**
 * Normalise a model-provided triage to the vocabulary: exact values pass through; a known
 * paraphrase maps to its value; anything else is `other_unclassified` with the raw text kept.
 */
export function normalizeMoonSleepTriage(value: unknown): {
  triage: MoonSleepTriage;
  raw: string | null;
  exact: boolean;
} {
  const nested =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>).type
      : undefined;
  const raw =
    typeof value === "string" ? value.trim() : typeof nested === "string" ? nested.trim() : "";
  if (!raw) {
    return { triage: "other_unclassified", raw: null, exact: false };
  }
  const key = raw.toLowerCase().replaceAll(/[\s-]+/gu, "_");
  if (TRIAGE_SET.has(key)) {
    return { triage: key as MoonSleepTriage, raw, exact: true };
  }
  for (const [pattern, triage] of TRIAGE_ALIASES) {
    if (pattern.test(raw)) {
      return { triage, raw, exact: false };
    }
  }
  return { triage: "other_unclassified", raw, exact: false };
}
