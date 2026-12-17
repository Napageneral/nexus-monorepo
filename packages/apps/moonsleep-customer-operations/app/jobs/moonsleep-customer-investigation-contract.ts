export const INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_ID =
  "jobdef_moonsleep_customer_investigation_v1";

export const INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_NAME =
  "moonsleep.customer_operations.investigate_no_effect_v1";

export const INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_SCRIPT_PATH =
  "internal://moonsleep-customer-investigation-v1";

/** Wait budget: turns of every customer queue in the one operating session (turn itself: 5 min). */
// Thirty minutes: an investigator child's reads cost 12–17 s each through the attempt bridge
// (2026-09-22, eleven reads per case), so a child runs 5–8 minutes before the manager's turn; the
// case budget holds both plus the queue waits between them.
export const MOONSLEEP_CUSTOMER_INVESTIGATION_TIMEOUT_MS = 30 * 60_000;

// Two attempts: a runtime call that hangs is cut by the bounded invoke and thrown as retryable, and the
// second attempt re-attaches to the same turn under the run id (2026-09-18: six inbounds in one day lost
// to runs that expired at the lease with their turn already answered).
// Three: a worker roll spends one attempt (the lease is recovered at once and the retry re-attaches
// to the same turn), and a second roll or a bounded-call timeout in the same run must not quarantine
// the case (2026-09-18: max 2 quarantined every investigation caught by two rolls in a row).
export const MOONSLEEP_CUSTOMER_INVESTIGATION_MAX_ATTEMPTS = 3;

/**
 * Every customer investigation asks the one operating session for a turn, and that session answers
 * one turn at a time. Investigations therefore run one at a time too: the rest stay queued, where they
 * hold no worker slot and no lane budget and their no-reply clock has not started. 2026-09-18: eight
 * ran at once, each holding a slot of the only worker that may run agent turns while it waited its
 * turn; the worker had no slot left for the turn itself and nothing moved until the oldest gave up
 * after 880 s. Runs waiting in line also timed out behind their siblings and were quarantined.
 */
export const MOONSLEEP_CUSTOMER_INVESTIGATION_SERIALIZATION_KEY =
  "moonsleep:customer-investigation:operating-session";

/**
 * The Job Definition's input contract. It names the sealed Situation input shape, not the prompt:
 * jobs.create and jobs.update do not accept input_contract_version (rows the operator script
 * creates carry the runtime default), so it only changes when the input shape does.
 */
export const MOONSLEEP_CUSTOMER_INVESTIGATION_INPUT_CONTRACT_VERSION =
  "moonsleep_customer_investigation_no_effect_v1";
/** The prompt and envelope contract; labels every turn and keys the intake's investigation invoke. */
export const MOONSLEEP_CUSTOMER_INVESTIGATION_PROMPT_VERSION =
  "moonsleep_customer_investigation_no_effect_v4";

/**
 * Which rule source a turn works from (Tyler 2026-09-17: A/B the policy-store reader against the
 * brief). `brief`: the published operating brief only. `policy_reader`: the policy store through
 * inspect focus=policy, the brief as notes. `ab_by_loop`: policy_reader for loops whose id ends in an
 * odd hex digit, brief for the rest, so the two halves are comparable on the same inbound mix.
 */
export const MOONSLEEP_POLICY_VARIANTS = ["brief", "policy_reader"] as const;
export type MoonSleepPolicyVariant = (typeof MOONSLEEP_POLICY_VARIANTS)[number];
export type MoonSleepPolicyVariantSetting = MoonSleepPolicyVariant | "ab_by_loop";
export const MOONSLEEP_DEFAULT_POLICY_VARIANT_SETTING: MoonSleepPolicyVariantSetting = "brief";

export function resolveMoonSleepPolicyVariant(
  setting: unknown,
  loopId: unknown,
): { variant: MoonSleepPolicyVariant; source: string } {
  const value = typeof setting === "string" ? setting.trim() : "";
  if (value === "brief" || value === "policy_reader") {
    return { variant: value, source: "config" };
  }
  if (value === "ab_by_loop") {
    const id = typeof loopId === "string" ? loopId.trim() : "";
    const last = id.slice(-1);
    const digit = Number.parseInt(last, 16);
    if (id && Number.isInteger(digit)) {
      return {
        variant: digit % 2 === 1 ? "policy_reader" : "brief",
        source: `ab_by_loop:${last}`,
      };
    }
    return { variant: "brief", source: "ab_by_loop:no_loop" };
  }
  return { variant: "brief", source: "default" };
}

export const MOONSLEEP_CUSTOMER_INVESTIGATION_MODEL = "codex-cli/gpt-6-astra";

export const MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ID =
  "session:moonsleep-customer-operations:main";
/**
 * The main thread rolls to a new generation once it carries this many transcript messages; the
 * brief (the agent's notes) is what carries across, so nothing business-critical lives only in the
 * old thread. Generation 1 is the bare id, later ones append ":<n>".
 */
export const MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ROLL_AFTER_MESSAGES = 120;
export function moonSleepMainSessionId(generation: number): string {
  return generation <= 1
    ? MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ID
    : `${MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ID}:${generation}`;
}
export function moonSleepMainSessionGeneration(sessionId: string): number | null {
  if (sessionId === MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ID) {
    return 1;
  }
  const prefix = `${MOONSLEEP_CUSTOMER_OPERATIONS_MAIN_SESSION_ID}:`;
  if (!sessionId.startsWith(prefix)) {
    return null;
  }
  const generation = Number(sessionId.slice(prefix.length));
  return Number.isInteger(generation) && generation > 1 ? generation : null;
}

/**
 * Phrases that turn an unknown into a customer-facing promise to look into it. Tyler 2026-09-07:
 * "we're checking whether any part has been labelled" is never acceptable; the draft states what
 * the evidence supports or is not written. Matched case-insensitively against the whole draft.
 */
export const MOONSLEEP_CUSTOMER_DRAFT_HEDGE_PATTERNS: readonly RegExp[] = [
  /\b(?:i|we)(?:'|’)?(?:m|re| am| are)\s+(?:just\s+|currently\s+|still\s+)?(?:checking|verifying|confirming|looking into|reviewing|investigating|double[- ]checking)\b/iu,
  /\b(?:i|we)(?:'|’)?ll\s+(?:check|verify|confirm|look into|review|investigate|get back to you|update you|let you know|follow up)\b/iu,
  /\b(?:i|we)\s+(?:will|need to|have to)\s+(?:check|verify|confirm|look into|review|investigate|get back to you|update you|let you know|follow up)\b/iu,
  /\bonce\s+(?:that|this|those|these|the|it|they)(?:\s+\w+){0,4}\s+(?:is|are)\s+(?:confirmed|verified|checked)\b/iu,
  /\b(?:as soon as|when)\s+(?:i|we)\s+(?:hear back|have confirmation|have confirmed|have verified|know more)\b/iu,
  /\bdoes(?:n't| not)\s+match\b/iu,
  /\bdiscrepanc(?:y|ies)\b/iu,
];

/** The first hedging phrase in a draft, or null when the draft only states facts. */
export function findMoonSleepCustomerDraftHedge(draft: unknown): string | null {
  if (typeof draft !== "string" || draft.trim().length === 0) {
    return null;
  }
  const text = draft.replaceAll(/\s+/gu, " ");
  for (const pattern of MOONSLEEP_CUSTOMER_DRAFT_HEDGE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      return match[0];
    }
  }
  return null;
}
