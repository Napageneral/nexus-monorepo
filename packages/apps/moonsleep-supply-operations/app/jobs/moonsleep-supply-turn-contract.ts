export const INTERNAL_MOONSLEEP_SUPPLY_TURN_JOB_ID = "jobdef_moonsleep_supply_turn_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_TURN_JOB_NAME = "moonsleep.supply_operations.turn_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_TURN_SCRIPT_PATH = "internal://moonsleep-supply-turn-v1";

/** Wait budget: turns of the one supply session queue behind each other (the turn itself: 5 min). */
/**
 * A run takes two turns (the loop's child, then the manager) on the worker the customer agent's
 * children share; 2026-09-22 those turns waited 8 to 11 minutes each and the 15-minute budget
 * quarantined four runs. Each turn may wait its own share; the job holds both.
 */
export const MOONSLEEP_SUPPLY_TURN_TIMEOUT_MS = 40 * 60_000;
export const MOONSLEEP_SUPPLY_CHILD_TURN_WAIT_MS = 20 * 60_000;
export const MOONSLEEP_SUPPLY_MANAGER_TURN_WAIT_MS = 15 * 60_000;
export const MOONSLEEP_SUPPLY_TURN_MAX_ATTEMPTS = 1;
/**
 * Every supply turn job asks the one supply session for a turn, and that session answers one turn
 * at a time. The turn jobs therefore run one at a time too (`jobs.invoke` serialization_key): the
 * rest stay queued, where they hold no slot of the one worker that runs agent turns, no lane budget,
 * and their no-reply clock has not started. 2026-09-18: waiting jobs of both agents filled that
 * worker and the turn they waited for could not be leased; supply turns sat 20 minutes in line.
 */
export const MOONSLEEP_SUPPLY_TURN_SERIALIZATION_KEY = "moonsleep:supply-turn:main-session";
export const MOONSLEEP_SUPPLY_TURN_INPUT_CONTRACT_VERSION = "moonsleep_supply_turn_v1";
/** The prompt and envelope contract; labels every turn. */
export const MOONSLEEP_SUPPLY_TURN_PROMPT_VERSION = "moonsleep_supply_turn_v1";
export const MOONSLEEP_SUPPLY_TURN_MODEL = "codex-cli/gpt-6-astra";

export const MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID =
  "session:moonsleep-supply-operations:main";
export const MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ROLL_AFTER_MESSAGES = 120;

export function moonSleepSupplyMainSessionId(generation: number): string {
  return generation <= 1
    ? MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID
    : `${MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID}:${generation}`;
}

export function moonSleepSupplyMainSessionGeneration(sessionId: string): number | null {
  if (sessionId === MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID) {
    return 1;
  }
  const prefix = `${MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID}:`;
  if (!sessionId.startsWith(prefix)) {
    return null;
  }
  const generation = Number(sessionId.slice(prefix.length));
  return Number.isInteger(generation) && generation > 1 ? generation : null;
}

/**
 * What a turn decides, for the decision ledger (Tyler, 2026-09-18: "each input maps to some kind of
 * output or decision"): nothing to change; facts to apply under the wrapper with no ruling needed;
 * or something that needs Tyler (a payment, a hold, a rung or promise change, a supplier message).
 */
export const MOONSLEEP_SUPPLY_DECISIONS = ["nothing", "facts", "needs_tyler"] as const;
export type MoonSleepSupplyDecision = (typeof MOONSLEEP_SUPPLY_DECISIONS)[number];

export const MOONSLEEP_SUPPLY_PROPOSAL_KINDS = [
  "pay",
  "ask_supplier",
  "hold",
  "rung_change",
  "promise_month",
  "quantity_or_split",
  "packaging",
  // A Place's count of our inbound stock to post (SC-C1; Tyler's go when it differs from the manifest).
  "record_receipt",
  // A message to a Place about our inbound stock: a late carton, a recount (SC-C20, Tyler's go).
  "ask_place",
  "other",
] as const;

/**
 * The supply capability rows a proposal can run as (docs/systems/supply-chain/capabilities.md,
 * SC-C1…SC-C23): what it does, who approves it and the write path. The approval comes from this
 * table, never from the model's words (Supply Desk plan step 4, 2026-09-22).
 */
export const MOONSLEEP_SUPPLY_CAPABILITIES: Readonly<
  Record<string, { action: string; approval: string; write_path: string }>
> = {
  // The approval and write path are the store's own words (Codex on #898: every exception kept).
  "SC-C1": {
    action: "Record a Facility Receipt",
    approval:
      "Tyler's go when the counts differ from the manifest, when the Place reported cartons only (SC-P19), or when the shipment revision moved; otherwise a standing grant once the node's count is on file",
    write_path:
      "POST /api/inventory/receipts (or the partner's own portal entry) under the wrapper, then the slice publishing the Facility Receipt object (SC-OP-16)",
  },
  "SC-C2": {
    action: "Post a count adjustment",
    approval:
      "Tyler's go whenever the adjustment would make a lane short of its active Reservations (then SC-C5); otherwise a standing grant for statements from the Place's named contacts",
    write_path: "scripts/fie_post_count_adjustments.py --apply under the 1a shape",
  },
  "SC-C9": {
    action: "Correct or create a canonical Supply object",
    approval:
      "standing grant for a correction with provenance; Tyler's go for a new Purchase Order, a payment fact, a cancellation, a written-off status, or a change that moves a customer promise month",
    write_path:
      "apply_canonical_object_slice.py <manifest> --apply --receipt-out as root on the primary under the wrapper",
  },
  "SC-C10": {
    action: "Declare a stuck or held shipment",
    approval: "Tyler's go (SC-P34)",
    write_path: "as SC-C9",
  },
  "SC-C13": {
    action: "Change a colour's Shopify quantity",
    approval: "Tyler's go (it changes what customers can buy)",
    write_path: "Shopify admin, or a scripted write with compare-and-set readback",
  },
  "SC-C14": {
    action: "Change a promise month or force a status",
    approval: "Tyler's go",
    write_path: "commit + wrangler deploy; a KV put for emergencies",
  },
  "SC-C17": {
    action: "Ingest a node count or a consumable hold",
    approval:
      "standing grant when the count is in the Place's own words from a named contact; Tyler's go to clear a hold",
    write_path: "the ingest bin or the API (SC-OP-27/28)",
  },
  "SC-C18": {
    action: "Record a Place closure, open day or pickup",
    approval: "standing grant (a partner's own words suffice)",
    write_path: "scripts/fie_record_node_calendar.py --apply in the container",
  },
  "SC-C20": {
    action: "Message the supplier or a Place",
    approval: "Tyler's go per message; supplier messages are Tyler's and Casey's",
    write_path: "gog gmail send from tyler@moonsleep.co; Alibaba chat by Tyler or Casey",
  },
  "SC-C21": { action: "Pay a supplier", approval: "Tyler only", write_path: "Mercury, by Tyler" },
  "SC-C22": {
    action: "Recommend a reorder",
    approval: "Tyler decides the order; the review never places one",
    write_path: "none: a recommendation",
  },
  "SC-C23": {
    action: "Revise a dispatch forecast",
    approval: "Tyler approves the exact version and its consumer and customer scope",
    write_path:
      "the existing reference writer under the production wrapper, with the SC-P57 change record",
  },
};

export function normalizeMoonSleepSupplyDecision(value: unknown): MoonSleepSupplyDecision | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (MOONSLEEP_SUPPLY_DECISIONS as readonly string[]).includes(text)
    ? (text as MoonSleepSupplyDecision)
    : null;
}

/**
 * The manager and its subagents (Tyler 2026-09-19: "central management agent with many subagents
 * for the incoming threads … I talk to the central manager, it passes high-level guidance to all
 * active threads"). The main session is the manager. Each loop (supplier · subject · topic) gets a
 * child session, a child of the manager, that reads the evidence and reports; the manager decides.
 */
export const MOONSLEEP_SUPPLY_LOOP_SESSION_ROLL_AFTER_MESSAGES = 80;
export const MOONSLEEP_SUPPLY_CHILD_PROMPT_VERSION = "moonsleep_supply_child_v1";
export const MOONSLEEP_SUPPLY_MANAGER_PROMPT_VERSION = "moonsleep_supply_manager_v1";
/** A message to the manager that opens with this is standing guidance for every child. */
export const MOONSLEEP_SUPPLY_GUIDANCE_MARKER = "[guidance]";
export const MOONSLEEP_SUPPLY_GUIDANCE_LIMIT = 8;

export function moonSleepSupplyLoopSessionId(loopId: string, generation: number): string {
  return `${MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID}:loop:${loopId}${generation > 1 ? `:${generation}` : ""}`;
}

export function moonSleepSupplyLoopSessionGeneration(
  sessionId: string,
): { loopId: string; generation: number } | null {
  const match = new RegExp(
    `^${MOONSLEEP_SUPPLY_OPERATIONS_MAIN_SESSION_ID.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:loop:(loop_[0-9a-f]+)(?::(\\d+))?$`,
    "u",
  ).exec(sessionId);
  if (!match) {
    return null;
  }
  return { loopId: match[1], generation: match[2] ? Number(match[2]) : 1 };
}

/** Turn jobs of one loop run one at a time; loops run beside each other. */
export function moonSleepSupplyTurnSerializationKey(loopId: string | null): string {
  return loopId ? `moonsleep:supply-turn:loop:${loopId}` : MOONSLEEP_SUPPLY_TURN_SERIALIZATION_KEY;
}
