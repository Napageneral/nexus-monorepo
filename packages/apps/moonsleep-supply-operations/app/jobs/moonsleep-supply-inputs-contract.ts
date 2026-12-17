import type { OperationsInputsProfile } from "./operations-input-cursor.js";
import { MOONSLEEP_INPUT_CURSOR_ATTRIBUTES } from "./cursor-attributes.js";
import {
  MOONSLEEP_SUPPLY_DOMAIN,
  MOONSLEEP_SUPPLY_OWNER_PACKAGE,
  MOONSLEEP_SUPPLY_SENDERS,
} from "./moonsleep-supply-loops-contract.js";

/**
 * The Supply Chain agent's input set (plan v2.2 "Every source" / "What wakes the agent"): the
 * registered supplier senders by email, every Alibaba conversation, and the inputs that arrive
 * later in A.3 (Tyler's own lane: ocean tracking, inbound legs, node histories). Nothing here has a
 * business effect; the intake opens loops and seals Situations, and the turn proposes.
 */
export const MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION = "2026-09-17.1";

export const INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_ID = "jobdef_moonsleep_supply_intake_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME = "moonsleep.supply_operations.intake_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_INTAKE_SCRIPT_PATH = "internal://moonsleep-supply-intake-v1";

export const INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID = "jobdef_moonsleep_supply_situation_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_NAME =
  "moonsleep.supply_operations.build_situation_v1";
export const INTERNAL_MOONSLEEP_SUPPLY_SITUATION_SCRIPT_PATH =
  "internal://moonsleep-supply-situation-v1";

export const MOONSLEEP_SUPPLY_INTAKE_PRODUCER_ID =
  "moonsleep.supply_operations.communication_intake";
export const MOONSLEEP_SUPPLY_INTAKE_TIMEOUT_MS = 2 * 60_000;
export const MOONSLEEP_SUPPLY_SITUATION_TIMEOUT_MS = 2 * 60_000;

/**
 * Our own Alibaba identities: the account id that appears in every conversation id
 * (2216843498932; Tyler's messages in the Surewal group carry it as sender) and the connection's
 * account ref. A message whose sender is one of these is our send, whatever the capture's
 * direction flag says (it reads "incoming" on every group message; measured on fatman 9/17).
 */
export const MOONSLEEP_SUPPLY_ALIBABA_OUR_IDS = ["2216843498932", "moonsleep-alibaba"] as const;
/** The live Surewal conversation (the group thread; the direct thread is the July historical import). */
export const MOONSLEEP_SUPPLY_ALIBABA_SUPPLIERS: Readonly<Record<string, string>> = {
  "$2$41442601924$PNM@icbu": "surewal",
};

/**
 * Our mailboxes, subscribed by SENDER: a supplier never sees our reply through the per-supplier
 * subscriptions (the sent copy has our address as sender and our mailbox as receiver), so one
 * subscription per mailbox brings our sends in; the intake keeps only those whose counterparty is
 * a supplier-domain contact (the ball flips) and drops the rest (`not_supply_counterparty`).
 */
export const MOONSLEEP_SUPPLY_OUR_MAILBOXES = [
  "tyler@moonsleep.co",
  "casey@moonsleep.co",
  "tyler@intent-systems.com",
] as const;

/** The Alibaba platform subscription: every conversation (Surewal direct + group, and every other supplier). */
export const INTERNAL_MOONSLEEP_SUPPLY_INTAKE_ALIBABA_SUBSCRIPTION_ID =
  "eventsub_moonsleep_supply_intake_alibaba_v1";

/** One subscription per registered Gmail sender; the id carries the address so a readback names it. */
export function moonSleepSupplySenderSubscriptionId(sender: string): string {
  const slug = sender
    .toLowerCase()
    .trim()
    .replaceAll(/[^a-z0-9]+/gu, "_")
    .replaceAll(/^_+|_+$/gu, "");
  return `eventsub_moonsleep_supply_intake_gmail_${slug}_v1`;
}

/** One cursor facet per polled input, attached to the loop actor Entity by instance key. */
export const MOONSLEEP_SUPPLY_INPUT_CURSOR_FACET_ID = "moonsleep.supply_operations.input_cursor";
export const MOONSLEEP_SUPPLY_INPUT_CURSOR_FACET_VERSION = 1;
export const MOONSLEEP_SUPPLY_INPUT_CURSOR_SLOT = "cursor";

export function moonSleepSupplyInputCursorAttachmentId(
  actorEntityId: string,
  input: string,
): string {
  return `${actorEntityId}:supply_input_cursor:${input}`;
}

export const MOONSLEEP_SUPPLY_INPUTS_PROFILE: OperationsInputsProfile = {
  policyVersion: MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION,
  domainScope: MOONSLEEP_SUPPLY_DOMAIN,
  ownerPackage: MOONSLEEP_SUPPLY_OWNER_PACKAGE,
  cursorFacet: {
    id: MOONSLEEP_SUPPLY_INPUT_CURSOR_FACET_ID,
    version: MOONSLEEP_SUPPLY_INPUT_CURSOR_FACET_VERSION,
    slot: MOONSLEEP_SUPPLY_INPUT_CURSOR_SLOT,
    name: "Supply Operations input cursor",
    attributes: MOONSLEEP_INPUT_CURSOR_ATTRIBUTES,
  },
  cursorAttachmentId: moonSleepSupplyInputCursorAttachmentId,
};

export const MOONSLEEP_SUPPLY_INPUT_SOURCES = [
  "gmail",
  "alibaba",
  "ocean",
  "inbound_tracking",
  "node_history",
] as const;
export type MoonSleepSupplyInputSource = (typeof MOONSLEEP_SUPPLY_INPUT_SOURCES)[number];

/**
 * Every change a supply input event can report. The field is named `change`, never `kind` (the
 * MoonSleep policy store forbids a data field named kind; NX-P17).
 */
export const MOONSLEEP_SUPPLY_INPUT_CHANGES = [
  "message_admitted",
  "our_send",
  "new_sender_seen",
  "alibaba_message",
  "alibaba_our_send",
  "automatic_reply_skipped",
  "internal_mail_skipped",
] as const;
export type MoonSleepSupplyInputChange = (typeof MOONSLEEP_SUPPLY_INPUT_CHANGES)[number];

export type MoonSleepSupplyInputEvent = {
  source: MoonSleepSupplyInputSource;
  change: MoonSleepSupplyInputChange;
  at: number;
  loop_id: string | null;
  supplier: string | null;
  canonical_subject_id: string | null;
  summary: string;
  /** Whether this class of input is meant to wake the agent (a turn); recorded, acted on once the turn lands. */
  wake: boolean;
};

/** The registry: every input the agent has, in one place, for the receipt and the input page. */
export const MOONSLEEP_SUPPLY_INPUT_REGISTRY = [
  ...MOONSLEEP_SUPPLY_SENDERS.map((row) => ({
    input: `gmail:${row.sender}`,
    source: "gmail" as const,
    mechanism: `record.ingested subscription (platform gmail, sender ${row.sender}) → ${INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME}`,
    cadence: "as it arrives",
    wakes: "admitted inbound → supply Situation → turn (turn lands with A.1 PR 2)",
    supplier: row.supplier,
    label: row.label,
  })),
  {
    input: "alibaba",
    source: "alibaba" as const,
    mechanism: `record.ingested subscription (platform alibaba, every conversation) → ${INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME}; the site's browser capture writes the Records every 5 minutes (SC-P36)`,
    cadence: "as the capture publishes",
    wakes: "incoming Surewal message → supply Situation → turn; our sends flip the ball",
    supplier: "surewal",
    label: "Alibaba Messenger (Rebecca direct + Surewal group + every other supplier)",
  },
  ...MOONSLEEP_SUPPLY_OUR_MAILBOXES.map((mailbox) => ({
    input: `gmail:${mailbox}`,
    source: "gmail" as const,
    mechanism: `record.ingested subscription (platform gmail, sender ${mailbox}: our sends) → ${INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME}; kept only when the counterparty is a supplier-domain contact`,
    cadence: "as we send",
    wakes: "no; our send flips the ball on the loop",
    supplier: null,
    label: `Our sends from ${mailbox}`,
  })),
  {
    input: "gmail:new_sender_tripwire",
    source: "gmail" as const,
    mechanism:
      "a sender on a supplier domain, or unknown, on no registered address: admitted, class unknown, reported as new_sender_seen",
    cadence: "as it arrives (only through the registered subscriptions today)",
    wakes: "no; Tyler registers or dismisses the sender",
    supplier: null,
    label: "New-sender tripwire",
  },
  {
    input: "ocean:matson_zim",
    source: "ocean" as const,
    mechanism: "A.3 (Tyler's lane): the site's browser capture of Matson and ZIM container pages",
    cadence: "-",
    wakes: "-",
    supplier: null,
    label: "Ocean tracking (not yet an input)",
  },
  {
    input: "inbound_tracking:legs",
    source: "inbound_tracking" as const,
    mechanism:
      "A.3 (Tyler's lane): supply_inbound_tracking_state via the ops API (hourly :35 sync, PR #4528)",
    cadence: "-",
    wakes: "-",
    supplier: null,
    label: "Inland legs (not yet an input)",
  },
  {
    input: "node_history:stages",
    source: "node_history" as const,
    mechanism:
      "A.3 (Tyler's lane): stage-duration, throughput and pickup histories for the estimate model (SC-P49)",
    cadence: "-",
    wakes: "-",
    supplier: null,
    label: "Node histories (not yet an input)",
  },
] as const;
