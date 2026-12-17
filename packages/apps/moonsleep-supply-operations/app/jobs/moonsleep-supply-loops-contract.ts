import { MOONSLEEP_LOOP_STATE_ATTRIBUTES } from "./loop-attributes.js";
import { MOONSLEEP_LOOP_POLICY } from "./moonsleep-loop-policy.js";
import {
  emailDomain,
  loopConfigurationReceipt,
  loopEvidenceProfiles,
  loopEvidenceSourceManifestSha256,
  loopIdForKey,
  normalizeLoopSubject,
  type LoopIdentityInput,
  type OperationsLoopProfile,
} from "./operations-loops-contract.js";

/**
 * The Supply Chain agent's loop profile:
 * the supply-side counterpart of Customer Operations on the same operations substrate. One loop
 * per supplier, canonical subject and topic: one Surewal chat carries many purchase orders and
 * many independent questions, so the loop is narrower than the thread and keyed by what the
 * message is about, never by the display subject (Tyler, 2026-09-14/17).
 *
 * Every constant here is this agent's own: its domain, policy, facet, evidence profiles and
 * counterparty vocabulary never collide with the customer agent's, so the two agents share code
 * and a graph but never a receipt, a facet or a loop.
 */
export const MOONSLEEP_SUPPLY_LOOP_POLICY_VERSION = "2026-09-17.1";
export const MOONSLEEP_SUPPLY_LOOP_POLICY_REF = "moonsleep.supply_operations.loops.v1";
export const MOONSLEEP_SUPPLY_LOOP_POLICY_REASON =
  "Supply Chain intake policy: every supplier, packaging, print, inspection or forwarder message opens or updates a loop keyed by supplier, canonical subject and topic; our sends flip the ball; facts apply under the wrapper, judgments are proposed (Tyler, 2026-09-17).";
export const MOONSLEEP_SUPPLY_LOOP_CONFIGURATION_RECEIPT_ID_PREFIX = `cfgrcpt_moonsleep_supply_operations_loops_${MOONSLEEP_SUPPLY_LOOP_POLICY_VERSION.replaceAll(/[^0-9a-z]/giu, "_")}`;

export const MOONSLEEP_SUPPLY_DOMAIN = "moonsleep.supply_operations";
export const MOONSLEEP_SUPPLY_OWNER_PACKAGE = "moonsleep-supply-operations";
export const MOONSLEEP_SUPPLY_LOOP_STATE_FACET_ID = "moonsleep.supply_operations.loop_state";
export const MOONSLEEP_SUPPLY_LOOP_STATE_FACET_VERSION = 1;
export const MOONSLEEP_SUPPLY_LOOP_STATE_SLOT = "state";

export const MOONSLEEP_SUPPLY_MESSAGE_FACT_PROFILE_ID = "moonsleep.supply_operations.message_fact";
export const MOONSLEEP_SUPPLY_LOOP_EVENT_OBSERVATION_PROFILE_ID =
  "moonsleep.supply_operations.loop_event";
export const MOONSLEEP_SUPPLY_LOOP_EVIDENCE_PROFILE_VERSION = "1.0.0";
export const MOONSLEEP_SUPPLY_LOOP_RESOLVER_ID = "moonsleep.supply_operations.loop_resolver";
export const MOONSLEEP_SUPPLY_LOOP_RESOLVER_VERSION = "1.0.0";
export const MOONSLEEP_SUPPLY_LOOP_OBSERVATION_SUBJECT_TYPE = "moonsleep.supply_operations.loop";

/**
 * Who is on the other side of a supply loop. `internal` is our own send seen from another of our
 * mailboxes; `unknown` is the tripwire class: a sender on no registered address, admitted (always
 * capture loops) and reported as `new_sender_seen` so Tyler can register or dismiss it.
 */
export const MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES = [
  "supplier",
  "packaging",
  "print",
  "inspection",
  "forwarder",
  "carrier",
  "internal",
  "unknown",
] as const;
export type MoonSleepSupplyCounterpartyClass =
  (typeof MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES)[number];

export function isMoonSleepSupplyCounterpartyClass(
  value: unknown,
): value is MoonSleepSupplyCounterpartyClass {
  return (
    typeof value === "string" &&
    (MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES as readonly string[]).includes(value)
  );
}

/** The suppliers the agent is responsible for (Tyler, 2026-09-17: Surewal, GAP, later Vistaprint). */
export const MOONSLEEP_SUPPLY_SUPPLIERS = ["surewal", "gap", "vistaprint", "hqts"] as const;
export type MoonSleepSupplySupplier = (typeof MOONSLEEP_SUPPLY_SUPPLIERS)[number];

export type MoonSleepSupplySender = {
  /** The subscription key: the sender's contact identifier exactly as record.ingested reports it. */
  sender: string;
  platform: "gmail";
  supplier: MoonSleepSupplySupplier;
  counterpartyClass: MoonSleepSupplyCounterpartyClass;
  /** Who this is, for the input page and the Situation. */
  label: string;
};

/**
 * The registered senders: one record.ingested subscription each (Finance runs its vendor
 * subscriptions the same way; ruling S2). Measured 9/15 on the standby over 150 days: ernestoc@
 * 312 records, ar@ 40, orders@ 8, bsmith@ 4 (GAP); vistaprint@mail.vistaprint.com 18; Surewal
 * email ~98; HQTS ~189. The Alibaba platform subscription is separate (every conversation).
 */
export const MOONSLEEP_SUPPLY_SENDERS: readonly MoonSleepSupplySender[] = [
  {
    sender: "s2@surewal.com",
    platform: "gmail",
    supplier: "surewal",
    counterpartyClass: "supplier",
    label: "Rebecca (Surewal) by email",
  },
  {
    sender: "ernestoc@greatampack.com",
    platform: "gmail",
    supplier: "gap",
    counterpartyClass: "packaging",
    label: "Ernesto (GAP) — polybags",
  },
  {
    sender: "ar@greatampack.com",
    platform: "gmail",
    supplier: "gap",
    counterpartyClass: "packaging",
    label: "GAP accounts receivable (invoices)",
  },
  {
    sender: "orders@greatampack.com",
    platform: "gmail",
    supplier: "gap",
    counterpartyClass: "packaging",
    label: "GAP order confirmations",
  },
  {
    sender: "bsmith@greatampack.com",
    platform: "gmail",
    supplier: "gap",
    counterpartyClass: "packaging",
    label: "GAP (B. Smith)",
  },
  {
    sender: "vistaprint@mail.vistaprint.com",
    platform: "gmail",
    supplier: "vistaprint",
    counterpartyClass: "print",
    label: "Vistaprint order mail (insert cards)",
  },
];

/**
 * The Places that receive our inbound stock. Their mail about deliveries, counts, damage, late
 * cartons and pickups is supply evidence (Tyler 2026-09-22, SC-P59); their mail about customer
 * orders, pulls and labels is the customer agent's (which reads every partner message too). A Place
 * message opens no supply loop: the loop evidence profile's counterparty classes are fixed at 1.0.0
 * and an observation head cannot advance to a breaking version, so a Place turn is decided on the
 * manager session with the Situation naming the Place.
 */
export const MOONSLEEP_SUPPLY_PLACES = ["lapillow", "borden"] as const;
export type MoonSleepSupplyPlace = (typeof MOONSLEEP_SUPPLY_PLACES)[number];

export type MoonSleepSupplyPlaceSender = {
  sender: string;
  platform: "gmail";
  place: MoonSleepSupplyPlace;
  label: string;
};

/** Measured 2026-09-22 over 14 days: jjp@ 60, sean@ 29, alejandra@ 26, gtp@ 14, zap@ 8, xochitl@ 5. */
export const MOONSLEEP_SUPPLY_PLACE_SENDERS: readonly MoonSleepSupplyPlaceSender[] = [
  {
    sender: "alejandra@lapillow.com",
    platform: "gmail",
    place: "lapillow",
    label: "Alejandra (LA Pillow): receiving counts",
  },
  {
    sender: "sean@lapillow.com",
    platform: "gmail",
    place: "lapillow",
    label: "Sean (LA Pillow): pickups, supplies",
  },
  {
    sender: "xochitl@lapillow.com",
    platform: "gmail",
    place: "lapillow",
    label: "Xochitl (LA Pillow)",
  },
  {
    sender: "orders@lapillow.com",
    platform: "gmail",
    place: "lapillow",
    label: "LA Pillow orders inbox",
  },
  { sender: "jjp@bordentextile.com", platform: "gmail", place: "borden", label: "Jim (Borden)" },
  { sender: "gtp@bordentextile.com", platform: "gmail", place: "borden", label: "Guy (Borden)" },
  { sender: "zap@bordentextile.com", platform: "gmail", place: "borden", label: "Zac (Borden)" },
  {
    sender: "sales@bordentextile.com",
    platform: "gmail",
    place: "borden",
    label: "Borden sales inbox",
  },
];

const PLACE_DOMAINS: ReadonlyArray<[domain: string, place: MoonSleepSupplyPlace]> = [
  ["lapillow.com", "lapillow"],
  ["bordentextile.com", "borden"],
];

/** Domains that place a sender with a supplier when the exact address is not registered (the tripwire still fires). */
const SUPPLIER_DOMAINS: ReadonlyArray<
  [
    domain: string,
    supplier: MoonSleepSupplySupplier,
    counterpartyClass: MoonSleepSupplyCounterpartyClass,
  ]
> = [
  ["surewal.com", "surewal", "supplier"],
  ["greatampack.com", "gap", "packaging"],
  ["vistaprint.com", "vistaprint", "print"],
  ["hqts.com", "hqts", "inspection"],
];

/** Our own mail domains: a sender here is our send, never a counterparty (same list as the customer agent). */
export const MOONSLEEP_SUPPLY_INTERNAL_MAIL_DOMAINS = [
  "moonsleep.co",
  "intent-systems.com",
] as const;
export function isMoonSleepSupplyInternalEmail(email: string | null | undefined): boolean {
  const domain = emailDomain(email);
  return MOONSLEEP_SUPPLY_INTERNAL_MAIL_DOMAINS.some(
    (ours) => domain === ours || domain.endsWith(`.${ours}`),
  );
}

export type MoonSleepSupplySenderResolution = {
  supplier: MoonSleepSupplySupplier | null;
  /** A Place (LA Pillow, Borden): its mail is supply evidence without a supply loop. */
  place: MoonSleepSupplyPlace | null;
  counterpartyClass: MoonSleepSupplyCounterpartyClass;
  /** True when the exact address is registered; false = tripwire (`new_sender_seen`). */
  registered: boolean;
  label: string | null;
};

/** Who a Gmail sender is to the supply agent: the registered address, else its domain, else unknown. */
export function resolveMoonSleepSupplySender(
  email: string | null | undefined,
): MoonSleepSupplySenderResolution {
  const address = (email ?? "").toLowerCase().trim();
  const exact = MOONSLEEP_SUPPLY_SENDERS.find((row) => row.sender === address);
  if (exact) {
    return {
      supplier: exact.supplier,
      place: null,
      counterpartyClass: exact.counterpartyClass,
      registered: true,
      label: exact.label,
    };
  }
  const place = MOONSLEEP_SUPPLY_PLACE_SENDERS.find((row) => row.sender === address);
  if (place) {
    // The loop class stays "unknown": a Place message never reaches the loop writer.
    return {
      supplier: null,
      place: place.place,
      counterpartyClass: "unknown",
      registered: true,
      label: place.label,
    };
  }
  if (isMoonSleepSupplyInternalEmail(address)) {
    return {
      supplier: null,
      place: null,
      counterpartyClass: "internal",
      registered: false,
      label: null,
    };
  }
  const domain = emailDomain(address);
  const parent = domain.split(".").slice(-2).join(".");
  const byDomain = SUPPLIER_DOMAINS.find(([known]) => known === domain || known === parent);
  if (byDomain) {
    return {
      supplier: byDomain[1],
      place: null,
      counterpartyClass: byDomain[2],
      registered: false,
      label: null,
    };
  }
  const placeByDomain = PLACE_DOMAINS.find(([known]) => known === domain || known === parent);
  if (placeByDomain) {
    return {
      supplier: null,
      place: placeByDomain[1],
      counterpartyClass: "unknown",
      registered: false,
      label: null,
    };
  }
  return {
    supplier: null,
    place: null,
    counterpartyClass: "unknown",
    registered: false,
    label: null,
  };
}

export function supplyCounterpartyClassForEmail(
  email: string | null | undefined,
): MoonSleepSupplyCounterpartyClass {
  return resolveMoonSleepSupplySender(email).counterpartyClass;
}

/**
 * What a supply message is about. Fixed vocabulary; the intake assigns it from the text and the
 * turn may refine it. One topic per loop: the same purchase order's shipping and payment questions
 * are two loops (Tyler 2026-09-14: one chat carries many independent questions).
 */
export const MOONSLEEP_SUPPLY_TOPICS = [
  "production",
  "shipping",
  "payment",
  "quality",
  "packaging",
  "general",
  // A Place's mail about our inbound stock (classifyMoonSleepSupplyPlaceTopic; never a supplier's).
  "receiving",
] as const;
export type MoonSleepSupplyTopic = (typeof MOONSLEEP_SUPPLY_TOPICS)[number];

const TOPIC_PATTERNS: ReadonlyArray<[MoonSleepSupplyTopic, RegExp]> = [
  [
    "payment",
    /\b(?:invoice|deposit|balance|wire|payment|remittance|t\/t|swift|paid|pay\b|bank|proforma|pi\b)/iu,
  ],
  [
    "shipping",
    /\b(?:ship(?:ping|ment|ped)?|vessel|container|etd|eta|b\/?l\b|mbl|hbl|freight|customs|forwarder|delivery|pick ?up|tracking|port|sailing|departure|trucking|cbp)/iu,
  ],
  [
    "quality",
    /\b(?:defect|inspection|inspect|qc\b|hqts|quality|report|aql|pilling|sample approv|rework)/iu,
  ],
  [
    "packaging",
    /\b(?:polybag|poly bag|bag(?:s)?\b|carton|box(?:es)?\b|insert card|cards?\b|label(?:s|ling)?\b|print(?:ing|ed)?\b|plate)/iu,
  ],
  [
    "production",
    /\b(?:production|fabric|cutting|sewing|mill|sample|schedule|lead time|dye|grey cloth|colou?r confirm|lot\b|batch)/iu,
  ],
];

const PLACE_RECEIVING_PATTERN =
  /\b(?:receiv(?:e|ed|ing)|count(?:s|ed)?\b|cartons?|pallets?|boxes arrived|arrived|delivered to us|our delivery|damaged?|short(?:age)?|missing|inventory|packing list|manifest|po ?\d|shipment \d|pick ?ups?|truck)/iu;

/**
 * A Place message's topic: "receiving" when it speaks about deliveries, counts, damage or pickups,
 * else "general" (the turn decides whether it is inbound stock or the customer agent's order mail).
 */
export function classifyMoonSleepSupplyPlaceTopic(text: unknown): MoonSleepSupplyTopic {
  const haystack = typeof text === "string" ? text.slice(0, 4000) : "";
  return PLACE_RECEIVING_PATTERN.test(haystack) ? "receiving" : "general";
}

/** The first topic whose words appear in the text (subject first, then body), else general. */
export function classifyMoonSleepSupplyTopic(text: unknown): MoonSleepSupplyTopic {
  const haystack = typeof text === "string" ? text.slice(0, 4000) : "";
  for (const [topic, pattern] of TOPIC_PATTERNS) {
    if (pattern.test(haystack)) {
      return topic;
    }
  }
  return "general";
}

export type MoonSleepSupplySubjectRef = {
  /** The reference class in strength order: pi, po, container, mbl, invoice. */
  type: "pi" | "po" | "container" | "mbl" | "invoice";
  value: string;
};

const REF_PATTERNS: ReadonlyArray<
  [MoonSleepSupplySubjectRef["type"], RegExp, (m: RegExpMatchArray) => string]
> = [
  ["pi", /\b(SWRC\d{5}(?:-\d{1,2})?)\b/giu, (m) => (m[1] ?? "").toUpperCase()],
  [
    "po",
    /\bPO[\s#-]?(\d{1,3})(?:-(\d{1,2}))?\b/giu,
    (m) => (m[2] ? `${m[1]}-${m[2]}` : (m[1] ?? "")),
  ],
  ["container", /\b([A-Z]{4}\d{7})\b/gu, (m) => m[1] ?? ""],
  [
    "mbl",
    /\b(?:MBL|HBL|B\/L|BL)[\s#:no.]*([A-Z]{2,5}[A-Z0-9-]{5,})\b/giu,
    (m) => (m[1] ?? "").toUpperCase(),
  ],
  [
    "invoice",
    /\b(?:invoice|inv)\b[\s#:.]*(?:no\.?\s*)?([A-Z0-9][A-Z0-9-]{3,})\b/giu,
    (m) => (m[1] ?? "").toUpperCase(),
  ],
];

/** Every supplier-side reference in the text, deduplicated, strongest class first. */
export function extractMoonSleepSupplySubjectRefs(text: unknown): MoonSleepSupplySubjectRef[] {
  const haystack = typeof text === "string" ? text.slice(0, 20_000) : "";
  const found: MoonSleepSupplySubjectRef[] = [];
  const seen = new Set<string>();
  for (const [type, pattern, pick] of REF_PATTERNS) {
    for (const match of haystack.matchAll(pattern)) {
      const value = pick(match);
      const key = `${type}:${value}`;
      if (value && !seen.has(key)) {
        seen.add(key);
        found.push({ type, value });
      }
    }
  }
  return found;
}

/**
 * The canonical subject a loop is about: the strongest reference the message carries, in the form
 * `<type>:<value>`; without one, the conversation itself (`thread:<id>`), so a loop still opens on
 * every message (always capture loops). Resolution of a reference to a canonical Supply object
 * (PI → Supply Shipment id) is the turn's work through the inspect capability; the key here is
 * the stable reference, which is what the objects themselves are keyed by.
 */
export function moonSleepSupplyCanonicalSubjectId(params: {
  refs: readonly MoonSleepSupplySubjectRef[];
  threadKey: string | null;
  subject: unknown;
}): string {
  const strongest = params.refs[0];
  if (strongest) {
    return `${strongest.type}:${strongest.value.toLowerCase()}`;
  }
  // A provider thread id is opaque (Alibaba ids carry case and `@`): its bytes are preserved.
  const thread = (params.threadKey ?? "").trim();
  if (thread) {
    return `thread:${thread}`;
  }
  return `subject:${normalizeLoopSubject(params.subject) || "(no subject)"}`;
}

/** The identity map the intake hands the loop profile for one message. */
export function moonSleepSupplyLoopIdentity(params: {
  supplier: string;
  canonicalSubjectId: string;
  topic: MoonSleepSupplyTopic;
}): Readonly<Record<string, string>> {
  return {
    supplier: params.supplier,
    canonical_subject_id: params.canonicalSubjectId,
    topic: params.topic,
  };
}

/**
 * One loop per supplier, canonical subject and topic (plan: loop id = loop_ + sha256("supply|" +
 * supplier + "|" + canonical subject id + "|" + topic)[:40]). Without an identity map (a caller
 * outside the intake) the address and the normalised subject stand in, as the customer profile does.
 */
export function moonSleepSupplyLoopId(input: LoopIdentityInput): string {
  const identity = input.identity ?? {};
  const supplier =
    (identity.supplier ?? "").trim().toLowerCase() ||
    resolveMoonSleepSupplySender(input.participantEmail).supplier ||
    emailDomain(input.participantEmail) ||
    "unknown";
  const rawSubjectId = (identity.canonical_subject_id ?? "").trim();
  const canonicalSubjectId = rawSubjectId
    ? rawSubjectId.startsWith("thread:")
      ? rawSubjectId
      : rawSubjectId.toLowerCase()
    : `subject:${normalizeLoopSubject(input.subject) || "(no subject)"}`;
  const topic = (identity.topic ?? "").trim().toLowerCase() || "general";
  return loopIdForKey(`supply|${supplier}|${canonicalSubjectId}|${topic}`);
}

export function moonSleepSupplySuccessorLoopId(
  input: LoopIdentityInput,
  closedLoopId: string,
): string {
  return loopIdForKey(`supply|successor|${closedLoopId}|${moonSleepSupplyLoopId(input)}`);
}

/** The Supply Chain agent's loop profile: what the shared substrate is parametrized with. */
export const MOONSLEEP_SUPPLY_LOOP_PROFILE: OperationsLoopProfile<MoonSleepSupplyCounterpartyClass> =
  {
    ...MOONSLEEP_LOOP_POLICY,
    domain: MOONSLEEP_SUPPLY_DOMAIN,
    ownerPackage: MOONSLEEP_SUPPLY_OWNER_PACKAGE,
    policyVersion: MOONSLEEP_SUPPLY_LOOP_POLICY_VERSION,
    policyRef: MOONSLEEP_SUPPLY_LOOP_POLICY_REF,
    policyReason: MOONSLEEP_SUPPLY_LOOP_POLICY_REASON,
    configurationReceiptIdPrefix: MOONSLEEP_SUPPLY_LOOP_CONFIGURATION_RECEIPT_ID_PREFIX,
    stateFacet: {
      id: MOONSLEEP_SUPPLY_LOOP_STATE_FACET_ID,
      version: MOONSLEEP_SUPPLY_LOOP_STATE_FACET_VERSION,
      slot: MOONSLEEP_SUPPLY_LOOP_STATE_SLOT,
      name: "Supply Operations loop state",
      // The same attribute contract as the customer agent's state until A.1 PR 2 generalises the
      // refs (order_refs → subject refs); the shared writer emits every one of these.
      attributes: MOONSLEEP_LOOP_STATE_ATTRIBUTES,
    },
    evidence: {
      messageFactProfileId: MOONSLEEP_SUPPLY_MESSAGE_FACT_PROFILE_ID,
      eventObservationProfileId: MOONSLEEP_SUPPLY_LOOP_EVENT_OBSERVATION_PROFILE_ID,
      profileVersion: MOONSLEEP_SUPPLY_LOOP_EVIDENCE_PROFILE_VERSION,
      resolverId: MOONSLEEP_SUPPLY_LOOP_RESOLVER_ID,
      resolverVersion: MOONSLEEP_SUPPLY_LOOP_RESOLVER_VERSION,
      observationSubjectType: MOONSLEEP_SUPPLY_LOOP_OBSERVATION_SUBJECT_TYPE,
      keyRoot: "moonsleep:supply-loops",
      episodeTitlePrefix: "Supply Operations message",
      episodePurpose:
        "Supply Operations loop evidence: one supplier-side message, whoever sent it.",
      factDescription:
        "One supplier, packaging, print, inspection or forwarder message as the supply intake saw it.",
      observationDescription:
        "One event on a Supply Operations loop: opened, inbound, outbound, or a turn.",
    },
    counterpartyClasses: MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES,
    defaultCounterpartyClass: "unknown",
    counterpartyClassForEmail: supplyCounterpartyClassForEmail,
    loopId: moonSleepSupplyLoopId,
    successorLoopId: moonSleepSupplySuccessorLoopId,
    subjectDisplayLimit: 200,
    eventRecordHistory: 50,
  };

/** Pinned by the supply contract test and the operator script's Python parity check. */
export const MOONSLEEP_SUPPLY_LOOP_EVIDENCE_SOURCE_MANIFEST_SHA256 =
  loopEvidenceSourceManifestSha256(MOONSLEEP_SUPPLY_LOOP_PROFILE);

export function moonSleepSupplyLoopEvidenceProfiles(): Array<Record<string, unknown>> {
  return loopEvidenceProfiles(MOONSLEEP_SUPPLY_LOOP_PROFILE);
}

export function moonSleepSupplyLoopConfigurationReceipt(actorEntityId: string): {
  id: string;
  sha256: string;
  body: Record<string, unknown>;
} {
  return loopConfigurationReceipt(MOONSLEEP_SUPPLY_LOOP_PROFILE, actorEntityId);
}
