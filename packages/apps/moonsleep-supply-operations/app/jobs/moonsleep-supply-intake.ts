import { isIdempotencyPayloadMismatch } from "./job-acceptance-contract.js";
import type { JobScriptContext } from "./runtime.js";
import { isAutomatedSenderEmail } from "./contact-identifiers.js";
import { admitMoonSleepInput } from "./moonsleep-intake-admission.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import {
  isMoonSleepGmailDraft,
  moonSleepCommunicationProjectionIds,
  moonSleepMessageDirection,
  type MoonSleepCommunicationRuntimeRecord,
} from "./communication-identity.js";
import {
  AUTOMATIC_REPLY_SUBJECT_PREFIXES,
  isMoonSleepInboundAutomaticReplyRecord,
  moonSleepAutoSubmittedValue,
} from "./automatic-replies.js";
import { isMoonSleepAutomaticReplyRecord, isMoonSleepGmailMessageRecord } from "./gmail-message.js";
import {
  alibabaAttachmentRowText,
  alibabaSpeakerLabel,
  foldAlibabaAttachmentRecords,
  foldedAttachments,
  isAlibabaAttachmentRecord,
  isOurAlibabaSender,
  mergeRecordsById,
  oldestInstantOf,
} from "./moonsleep-supply-alibaba-thread.js";
import {
  MOONSLEEP_SUPPLY_INPUTS_PROFILE,
  MOONSLEEP_SUPPLY_ALIBABA_OUR_IDS,
  MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION,
  type MoonSleepSupplyInputEvent,
} from "./moonsleep-supply-inputs-contract.js";
import { readMoonSleepSupplyInputs, type SupplyInputsHealth } from "./moonsleep-supply-inputs.js";
import {
  classifyMoonSleepSupplyPlaceTopic,
  classifyMoonSleepSupplyTopic,
  MOONSLEEP_SUPPLY_PLACES,
  extractMoonSleepSupplySubjectRefs,
  MOONSLEEP_SUPPLY_LOOP_PROFILE,
  MOONSLEEP_SUPPLY_TOPICS,
  moonSleepSupplyCanonicalSubjectId,
  isMoonSleepSupplyInternalEmail,
  moonSleepSupplyLoopIdentity,
  resolveMoonSleepSupplySender,
  type MoonSleepSupplyCounterpartyClass,
  type MoonSleepSupplyPlace,
  type MoonSleepSupplySubjectRef,
  type MoonSleepSupplyTopic,
} from "./moonsleep-supply-loops-contract.js";
import {
  MOONSLEEP_SUPPLY_TURN_SERIALIZATION_KEY,
  moonSleepSupplyTurnSerializationKey,
} from "./moonsleep-supply-turn-contract.js";
import { loopActorEntityId } from "./operations-loops-contract.js";
import { readLoopState, recordIntakeLoop } from "./operations-loops.js";
import { asObject, asString, asArray, nonRetryable } from "./operations-values.js";

/**
 * The Supply Chain agent's intake (plan v2.2 "One inbound end to end"): one job run per
 * record.ingested event from a registered supplier sender (Gmail) or any Alibaba conversation.
 * It reads the Record, decides the skip class, extracts the supplier-side references (PI, PO,
 * container, MBL, invoice) and the topic, opens or updates the loop keyed by supplier + canonical
 * subject + topic on the shared substrate, records the input event, and queues one supply
 * Situation for an admitted inbound. Our own sends flip the ball and queue nothing. Nothing here
 * has a business effect; the turn (A.1 PR 2) proposes.
 *
 * A sender on no registered address is still admitted (always capture loops, Tyler 2026-09-07) and
 * reported as `new_sender_seen` (the tripwire, ruling S2) so Tyler can register or dismiss it.
 */
type RuntimeEvent = { id?: unknown; type?: unknown; properties?: unknown };

type SupplyRecord = MoonSleepCommunicationRuntimeRecord & {
  container_id?: unknown;
  space_id?: unknown;
  sender_name?: unknown;
  payload?: unknown;
  metadata?: unknown;
};

function emailAddress(value: unknown): string | null {
  const text = asString(value).toLowerCase();
  const match = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/u);
  return match?.[0] ?? null;
}
function metadataValue(record: SupplyRecord, field: string): unknown {
  const metadata = asObject(record.metadata);
  const payload = asObject(record.payload);
  return (
    metadata[field] ??
    asObject(metadata.headers)[field] ??
    payload[field] ??
    asObject(payload.metadata)[field]
  );
}

/** The token a deliberate re-read carries into its turn's idempotency key. */
export const MOONSLEEP_SUPPLY_REREAD_TOKEN = /^[A-Za-z0-9._:-]{1,64}$/u;

export const MOONSLEEP_SUPPLY_INTAKE_PLATFORMS = ["gmail", "alibaba"] as const;
type SupplyPlatform = (typeof MOONSLEEP_SUPPLY_INTAKE_PLATFORMS)[number];

function eventsFromInput(input: Record<string, unknown>): RuntimeEvent[] {
  if (Array.isArray(input.events)) {
    if (input.events.length > 0) {
      return input.events.map((event) => asObject(event));
    }
  } else if (input.event) {
    return [asObject(input.event)];
  }
  throw nonRetryable("supply intake requires event or events");
}

/**
 * A backfill event: the operator replays a Record older than the live intake so its loop exists
 * (who spoke, whose turn, waiting since when), with every bookkeeping step of a live admission and
 * no Situation, no turn, no card. Loop calls are idempotent per Record and dated by the message, so
 * a month of history builds the loops as they would have been (2026-09-21: the agent held no loop
 * for anything before 2026-09-17 23:42Z).
 */
export function isHistoryOnlyEvent(event: RuntimeEvent): boolean {
  return asObject(event.properties).history_only === true;
}

function sourceFromEvent(event: RuntimeEvent): { recordId: string; platform: SupplyPlatform } {
  const properties = asObject(event.properties);
  const platform = asString(properties.platform);
  if (
    asString(event.type) !== "record.ingested" ||
    !(MOONSLEEP_SUPPLY_INTAKE_PLATFORMS as readonly string[]).includes(platform)
  ) {
    throw nonRetryable("supply intake accepts only gmail or alibaba record.ingested events");
  }
  const recordId = asString(properties.record_id);
  if (!recordId) {
    throw nonRetryable("supply intake event requires record_id");
  }
  return { recordId, platform: platform as SupplyPlatform };
}

async function readRecord(ctx: JobScriptContext, id: string): Promise<SupplyRecord> {
  const result = await ctx.invoke<{ record?: SupplyRecord }>("records.get", { id });
  if (!result.record || asString(result.record.id) !== id) {
    throw nonRetryable(`record is unavailable: ${id}`);
  }
  return result.record;
}

async function fanOutEvents(
  ctx: JobScriptContext,
  events: RuntimeEvent[],
): Promise<Record<string, unknown>> {
  const runs = await Promise.all(
    events.map(async (event) => {
      const { recordId } = sourceFromEvent(event);
      try {
        const invoked = await ctx.invoke<{ run?: { id?: unknown }; replayed?: unknown }>(
          "jobs.invoke",
          {
            job_id: ctx.job.id,
            trigger_source: "moonsleep_supply_intake_batch",
            input: { event },
            max_attempts: 4,
            idempotency_key: `moonsleep:supply-intake:${MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION}:${recordId}`,
          },
        );
        return {
          record_id: recordId,
          job_run_id: asString(invoked.run?.id) || null,
          replayed: invoked.replayed === true,
        };
      } catch (error) {
        if (!isIdempotencyPayloadMismatch(error)) {
          throw error;
        }
        return { record_id: recordId, job_run_id: null, replayed: true };
      }
    }),
  );
  return { ok: true, fanout_count: runs.length, runs };
}

/** The canonical Entity behind a counterparty contact, minted through the identity observation path. */
async function observeCounterpartyEntity(
  ctx: JobScriptContext,
  params: {
    platform: string;
    spaceId: string;
    contactId: string;
    name: string;
    sourceRecordId: string;
    observedAt: number;
    entityType: "person" | "organization";
  },
): Promise<string> {
  const identity = await ctx.invoke<{ canonical_entity_id?: unknown }>("contacts.observe", {
    platform: params.platform,
    space_id: params.spaceId,
    contact_id: params.contactId,
    source_observation_id: params.sourceRecordId,
    observed_at: params.observedAt,
    entity_name: params.name,
    entity_type: params.entityType,
  });
  return asString(identity.canonical_entity_id);
}

type SupplyMessage = {
  platform: SupplyPlatform;
  direction: "inbound" | "outbound" | "unknown";
  /** The counterparty's contact identifier: an address (Gmail) or `alibaba:<ali id>`. */
  counterpartyContact: string;
  counterpartyName: string;
  supplier: string;
  counterpartyClass: MoonSleepSupplyCounterpartyClass;
  /** A Place (LA Pillow, Borden): supply evidence without a supply loop (SC-P59). */
  place: MoonSleepSupplyPlace | null;
  registered: boolean;
  /** Gmail: the sender address as captured; the internal-mail and identity checks read it. */
  senderEmail: string | null;
  /** Gmail: the Logical Message id (RFC Message-ID based), the same for every mailbox's capture. */
  logicalMessageId: string | null;
  subject: string;
  text: string;
  /** The conversation key loops fall back to: stable across mailboxes (gmail) or the Alibaba conversation id. */
  threadKey: string | null;
  /** The provider thread id, for reading the thread's Records. */
  providerThreadId: string | null;
  mailbox: string | null;
  occurredAt: number;
  payloadSha256: string;
  connectionId: string | null;
  spaceId: string;
  /** Which contacts.observe identity this counterparty is observed under. */
  contactPlatform: string;
  contactId: string;
  entityType: "person" | "organization";
};

/**
 * What the supply intake needs from a Gmail message Record. The conversation key is the
 * projection's conversation id (RFC References based), the same whichever of our mailboxes
 * captured the email; the Gmail thread id is mailbox-specific and only used to read the thread.
 */
function readGmailMessage(record: SupplyRecord): SupplyMessage {
  const direction = moonSleepMessageDirection(record);
  const projection = moonSleepCommunicationProjectionIds(record, asString(record.id));
  const sender = emailAddress(record.sender_contact_id);
  const external =
    asString(projection.external_participant_email).toLowerCase() ||
    (direction === "inbound" ? (sender ?? "") : outboundCounterparty(record));
  const resolution = resolveMoonSleepSupplySender(external);
  const subject = asString(metadataValue(record, "subject"));
  const content = asString(record.content);
  const gmailThreadId =
    asString(record.thread_id) || asString(metadataValue(record, "thread_id")) || null;
  const conversationId = asString(projection.conversation_id) || null;
  return {
    platform: "gmail",
    direction,
    counterpartyContact: external,
    counterpartyName: external,
    supplier: resolution.supplier ?? resolution.place ?? external.split("@")[1] ?? "unknown",
    counterpartyClass: resolution.counterpartyClass,
    place: resolution.place,
    registered: resolution.registered,
    senderEmail: sender,
    logicalMessageId: asString(projection.logical_message_id) || null,
    subject,
    text: `${subject}\n${content}`,
    threadKey: conversationId ?? gmailThreadId,
    providerThreadId: gmailThreadId,
    mailbox:
      direction === "outbound"
        ? emailAddress(record.sender_contact_id)
        : emailAddress(record.receiver_contact_id),
    occurredAt: Number(record.timestamp) || Date.now(),
    payloadSha256: asString(metadataValue(record, "immutable_record_payload_sha256")),
    connectionId: asString(record.connection_id) || null,
    spaceId: "",
    contactPlatform: "email",
    contactId: external,
    entityType: "person",
  };
}

/**
 * What the supply intake needs from an Alibaba Messenger Record as the site's browser capture
 * writes it (read live on fatman 2026-09-17, group thread `$2$41442601924$PNM@icbu`): the
 * conversation id is `container_id`/`thread_id`; `sender_contact_id` is the speaker's Alibaba id
 * (Rebecca 2215891521413, or OUR account 2216843498932 when Tyler writes); `metadata.direction`
 * is "incoming" for EVERY message of the group thread, so direction comes from the sender being
 * one of our ids (job config `alibaba_our_ids`), never from the capture's flag. The speaker's name
 * is in `metadata.adapter_contacts[]` (sender_id → sender_name); the conversation's own entry
 * (sender_id == container_id) names the supplier conversation ("MoonSleep Project -Surewal").
 *
 * The counterparty of a supply loop is the supplier conversation as one organization Entity
 * (contact = the conversation id), whoever spoke; the speaker is display only. The supplier key
 * is the job config's `alibaba_suppliers` map (conversation id → supplier), else a slug of the
 * conversation name, else the conversation id.
 */
/** The capture's placeholders for a post with no text: "[Alibaba message without a text body]", "[Alibaba attachment: …]". */
export function isAlibabaMessageWithoutText(content: string): boolean {
  const text = content.trim();
  if (!text) {
    return true;
  }
  const withoutPlaceholders = text
    .replaceAll(/\[Alibaba message without a text body\]/gu, "")
    .replaceAll(/\[Alibaba attachment:[^\]]*\]/gu, "")
    .trim();
  return withoutPlaceholders.length === 0;
}

function readAlibabaMessage(record: SupplyRecord, config: Record<string, unknown>): SupplyMessage {
  const meta = asObject(record.metadata);
  const payloadMeta = asObject(asObject(record.payload).metadata);
  const conversationId =
    asString(record.container_id) ||
    asString(record.thread_id) ||
    asString(payloadMeta.conversation_id) ||
    asString(meta.conversation_id) ||
    asString(meta.supplier_account_id);
  const sender = asString(record.sender_contact_id);
  const configuredOurIds = asArray(config.alibaba_our_ids).map(asString).filter(Boolean);
  const ourIds = new Set(
    [
      ...(configuredOurIds.length > 0 ? configuredOurIds : MOONSLEEP_SUPPLY_ALIBABA_OUR_IDS),
      asString(meta.message_receiver_id),
      asString(record.receiver_contact_id),
      asString(meta.provider_account_ref),
    ].filter(Boolean),
  );
  const rawDirection = asString(meta.direction) || asString(payloadMeta.direction);
  const direction: SupplyMessage["direction"] = !sender
    ? "unknown"
    : ourIds.has(sender) || rawDirection === "outgoing" || rawDirection === "outbound"
      ? "outbound"
      : "inbound";
  const contacts = asArray(meta.adapter_contacts).map((row) => asObject(row));
  const contactName = (id: string): string =>
    asString(contacts.find((row) => asString(row.sender_id) === id)?.sender_name);
  const conversationName = contactName(conversationId) || asString(meta.company_name);
  // records.get keeps the captured sender under payload.source_metadata.sender; adapter_contacts
  // and a top-level sender_name are the fallbacks. On a group thread the capture names every
  // contact after the conversation ("MoonSleep Project -Surewal"), which is not a speaker: a name
  // equal to the conversation's is dropped (measured on fatman 2026-09-18, loop_07e689…).
  const capturedSender = asObject(asObject(asObject(record.payload).source_metadata).sender);
  const speakerCandidate =
    (asString(capturedSender.id) === sender ? asString(capturedSender.name) : "") ||
    contactName(sender) ||
    asString(record.sender_name);
  const speaker = speakerCandidate && speakerCandidate !== conversationName ? speakerCandidate : "";
  const suppliers = asObject(config.alibaba_suppliers);
  const supplier =
    asString(suppliers[conversationId]).toLowerCase() ||
    (conversationName
      ? conversationName
          .toLowerCase()
          .replaceAll(/[^a-z0-9]+/gu, "_")
          .replaceAll(/^_+|_+$/gu, "")
          .slice(0, 40)
      : "") ||
    `alibaba:${conversationId || "unknown"}`;
  const content = asString(record.content);
  return {
    platform: "alibaba",
    direction,
    counterpartyContact: `alibaba:${conversationId || "unknown"}`,
    counterpartyName: conversationName || supplier,
    supplier,
    counterpartyClass: "supplier",
    place: null,
    // An Alibaba conversation is a registered input by construction (the platform subscription).
    registered: true,
    senderEmail: null,
    logicalMessageId: null,
    subject:
      speaker && direction === "inbound"
        ? `${conversationName || supplier} (${speaker})`
        : conversationName || supplier,
    text: content,
    threadKey: conversationId || null,
    providerThreadId: conversationId || null,
    mailbox: null,
    occurredAt: Number(record.timestamp) || Date.now(),
    payloadSha256: asString(metadataValue(record, "immutable_record_payload_sha256")),
    connectionId: asString(record.connection_id) || null,
    spaceId: asString(record.space_id),
    contactPlatform: "alibaba",
    contactId: conversationId,
    entityType: "organization",
  };
}

/**
 * An automatic reply from a supplier-side sender. A REGISTERED sender's automated documents are
 * evidence (GAP invoices and order confirmations arrive with Auto-Submitted: auto-generated or
 * Precedence: bulk), so only an out-of-office subject, a vendor auto-reply header or one of our
 * own auto-replies skips them; an unregistered sender also gets the customer intake's fuller
 * Auto-Submitted / Precedence test.
 */
function isSupplyAutomaticReply(record: SupplyRecord, registered: boolean): boolean {
  if (isMoonSleepAutomaticReplyRecord(record)) {
    return true;
  }
  const subject = asString(metadataValue(record, "subject")).toLowerCase();
  if (AUTOMATIC_REPLY_SUBJECT_PREFIXES.some((prefix) => subject.startsWith(prefix))) {
    return true;
  }
  const headers = asObject(asObject(record.metadata).headers);
  const headerNames = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  if (headerNames.has("x-autoreply") || headerNames.has("x-autorespond")) {
    return true;
  }
  // An out-of-office reply is never evidence, registered sender or not (Codex on #894: a Place's
  // auto-reply to our count request opened a Situation); a registered sender's auto-generated mail
  // (an invoice, an order confirmation) still is.
  if (moonSleepAutoSubmittedValue(record) === "auto-replied") {
    return true;
  }
  return !registered && isMoonSleepInboundAutomaticReplyRecord(record);
}

/**
 * Our send's counterparty when the projection names no single external participant (a send to two
 * of a Place's or supplier's people, or with our own mailboxes copied): the first recipient that
 * resolves to a supplier or a Place, else the first external recipient, else the receiver.
 */
function outboundCounterparty(record: SupplyRecord): string {
  const recipients = [
    // A stored recipient is {id, name} or the bare address.
    ...asArray((record as Record<string, unknown>).recipients).map((value) =>
      emailAddress(typeof value === "object" && value !== null ? asObject(value).id : value),
    ),
    emailAddress(record.receiver_contact_id),
  ].filter((address): address is string => Boolean(address));
  const external = recipients.filter((address) => !isMoonSleepSupplyInternalEmail(address));
  const known = external.find((address) => {
    const resolution = resolveMoonSleepSupplySender(address);
    return resolution.supplier !== null || resolution.place !== null;
  });
  return known ?? external[0] ?? recipients[0] ?? "";
}

type RecordCursor = { timestamp: number; received_at: number; id: string };

function hasRecordCursor(row: SupplyRecord): row is SupplyRecord & RecordCursor {
  const { timestamp, received_at, id } = row;
  return (
    typeof timestamp === "number" &&
    Number.isSafeInteger(timestamp) &&
    timestamp > 0 &&
    typeof received_at === "number" &&
    Number.isSafeInteger(received_at) &&
    received_at >= 0 &&
    typeof id === "string" &&
    id.length > 0 &&
    id.trim() === id
  );
}

/** Ascending provider order. A negative result proves a is strictly earlier than b. */
function compareRecordCursors(a: RecordCursor, b: RecordCursor): number {
  return (
    a.timestamp - b.timestamp ||
    a.received_at - b.received_at ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** How many earlier Records of the thread a reference-less message may inherit its subject from. */
const SUBJECT_INHERIT_WINDOW = 20;

/**
 * A message without a reference of its own ("Wire sent today") is about what the conversation was
 * last about: the newest earlier Record in the same provider thread that carries a reference lends
 * its strongest one. Unresolvable (no earlier reference in the window, or the read fails) means the
 * thread key stands and the Situation says so (`subject_inherited: false`).
 */
async function inheritSubjectRefs(
  ctx: JobScriptContext,
  message: SupplyMessage,
  trigger: SupplyRecord,
): Promise<{ refs: MoonSleepSupplySubjectRef[]; fromRecordId: string | null }> {
  // occurredAt may be the wall clock when the original timestamp is unavailable.
  if (!message.providerThreadId || !hasRecordCursor(trigger)) {
    return { refs: [], fromRecordId: null };
  }
  try {
    const listed = await ctx.invoke<{ records?: unknown[] }>("records.list", {
      platform: message.platform,
      thread_id: message.providerThreadId,
      limit: SUBJECT_INHERIT_WINDOW,
    });
    const earlier = asArray(listed.records)
      .map((row) => asObject(row) as SupplyRecord)
      .filter(hasRecordCursor)
      .filter((row) => row.id !== trigger.id && compareRecordCursors(row, trigger) < 0)
      .toSorted((a, b) => compareRecordCursors(b, a));
    for (const row of earlier) {
      const subject = asString(metadataValue(row, "subject"));
      const refs = extractMoonSleepSupplySubjectRefs(`${subject}\n${asString(row.content)}`);
      if (refs.length > 0) {
        return { refs, fromRecordId: row.id };
      }
    }
  } catch (error) {
    ctx.log.warn(
      `supply intake subject inheritance failed for ${trigger.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { refs: [], fromRecordId: null };
}

function inputEvent(
  message: SupplyMessage,
  change: MoonSleepSupplyInputEvent["change"],
  loopId: string | null,
  canonicalSubjectId: string | null,
  summary: string,
  wake: boolean,
): MoonSleepSupplyInputEvent {
  return {
    source: message.platform,
    change,
    at: message.occurredAt,
    loop_id: loopId,
    supplier: message.supplier,
    canonical_subject_id: canonicalSubjectId,
    summary: summary.slice(0, 300),
    wake,
  };
}

async function processIntakeEvent(
  ctx: JobScriptContext,
  event: RuntimeEvent,
): Promise<Record<string, unknown>> {
  const { recordId, platform } = sourceFromEvent(event);
  const config = asObject(ctx.job.config);
  const record = await readRecord(ctx, recordId);
  if (platform === "gmail" && !isMoonSleepGmailMessageRecord(recordId, record)) {
    return {
      ok: true,
      source_record_id: recordId,
      admitted: false,
      skip_reason: "not_gmail_message",
    };
  }
  // Only the live capture's messages (source_record_type alibaba.message); the July historical
  // import (`record_revision_…`, type text, no sender) is history, never an input.
  if (
    platform === "alibaba" &&
    (asString(record.platform) !== "alibaba" ||
      asString(record.source_record_type) !== "alibaba.message")
  ) {
    return {
      ok: true,
      source_record_id: recordId,
      admitted: false,
      skip_reason: "not_alibaba_message",
    };
  }
  // Tyler 2026-09-18: an Alibaba message with no text body (an attachment-only post, a sticker,
  // an image) carries nothing a turn can decide on; the attachment itself is read by the agent's
  // attachment workflow, not by a turn on its placeholder. Skipped, never a Situation.
  if (platform === "alibaba" && isAlibabaMessageWithoutText(asString(record.content))) {
    return {
      ok: true,
      source_record_id: recordId,
      admitted: false,
      skip_reason: "alibaba_no_text_body",
    };
  }
  const message =
    platform === "gmail" ? readGmailMessage(record) : readAlibabaMessage(record, config);
  const agentEntityId = loopActorEntityId(config);
  const ownRefs = extractMoonSleepSupplySubjectRefs(message.text);
  const topic = message.place
    ? classifyMoonSleepSupplyPlaceTopic(message.text)
    : classifyMoonSleepSupplyTopic(message.text);
  // The Situation's class: a Place's mail says "place" (never a loop class; it opens no loop).
  const situationClass = message.place ? "place" : message.counterpartyClass;
  const base = {
    ok: true,
    source_record_id: recordId,
    platform,
    supplier: message.supplier,
    counterparty_class: situationClass,
    // The counterparty contact (an address, or alibaba:<conversation id>): the feed projector shows
    // and searches it; our own address is never the counterparty of our send.
    counterparty_contact: message.counterpartyContact || null,
    topic,
    refs: ownRefs,
  };
  const skipped = (skipReason: string, change: MoonSleepSupplyInputEvent["change"] | null) => ({
    ...base,
    canonical_subject_id: null,
    admitted: false,
    skip_reason: skipReason,
    loop: { loop_id: null, skipped: skipReason },
    input_events: change
      ? [inputEvent(message, change, null, null, `${skipReason}: ${message.subject}`, false)]
      : [],
  });

  // Skip classes, decided before any bookkeeping. A draft is nothing yet, whatever its direction.
  if (platform === "gmail" && isMoonSleepGmailDraft(record)) {
    return skipped("gmail_draft", null);
  }
  if (message.direction === "unknown") {
    return skipped("direction_unresolved", null);
  }
  if (platform === "gmail" && message.direction === "inbound") {
    if (isSupplyAutomaticReply(record, message.registered)) {
      return skipped("automatic_reply", "automatic_reply_skipped");
    }
    // Our own mail reaching another of our mailboxes (Tyler → Rebecca, cc Casey) is our send seen
    // twice, never supplier inbound: the sender decides, not the projected external participant.
    if (
      isMoonSleepSupplyInternalEmail(message.senderEmail) ||
      message.counterpartyClass === "internal"
    ) {
      return skipped("internal_mail", "internal_mail_skipped");
    }
    if (!message.senderEmail || message.senderEmail !== message.counterpartyContact) {
      return skipped("identity_pending", null);
    }
    if (!message.registered && isAutomatedSenderEmail(message.senderEmail)) {
      return skipped("automated_sender", null);
    }
  }
  if (
    platform === "gmail" &&
    message.direction === "outbound" &&
    (message.counterpartyClass === "internal" ||
      (message.counterpartyClass === "unknown" && !message.place))
  ) {
    // Our sends arrive through the our-mailbox subscriptions; only a supplier-domain counterparty
    // is a supply loop. A stranger we wrote to is not a tripwire (that is inbound only).
    return skipped("not_supply_counterparty", null);
  }
  if (!agentEntityId) {
    return skipped("loop_actor_entity_id missing from intake job config", null);
  }

  // The subject: the message's own strongest reference, else the conversation's last one.
  const inherited =
    ownRefs.length > 0
      ? { refs: [], fromRecordId: null }
      : await inheritSubjectRefs(ctx, message, record);
  const refs = ownRefs.length > 0 ? ownRefs : inherited.refs;
  const canonicalSubjectId = moonSleepSupplyCanonicalSubjectId({
    refs,
    threadKey: message.threadKey,
    subject: message.subject,
  });
  const identity = moonSleepSupplyLoopIdentity({
    supplier: message.supplier,
    canonicalSubjectId,
    topic,
  });
  const subjectBase = {
    ...base,
    canonical_subject_id: canonicalSubjectId,
    subject_inherited: inherited.fromRecordId !== null,
    subject_inherited_from: inherited.fromRecordId,
  };

  const counterpartyEntityId = await observeCounterpartyEntity(ctx, {
    platform: message.contactPlatform,
    spaceId: message.spaceId,
    contactId: message.contactId,
    name: message.counterpartyName || message.contactId,
    sourceRecordId: recordId,
    observedAt: message.occurredAt,
    entityType: message.entityType,
  });
  if (!counterpartyEntityId) {
    throw nonRetryable("supply intake contact observation returned no canonical Entity");
  }
  // A Place's mail opens no supply loop (see MOONSLEEP_SUPPLY_PLACES); the turn decides it on the
  // manager session and the Situation names the Place.
  const loop = message.place
    ? { loop_id: null, skipped: "place_mail_opens_no_supply_loop" }
    : await recordIntakeLoop(ctx, MOONSLEEP_SUPPLY_LOOP_PROFILE, {
        participantEmail: message.counterpartyContact,
        subject: message.subject,
        direction: message.direction,
        counterpartyEntityId,
        agentEntityId,
        recordId,
        payloadSha256: message.payloadSha256,
        platform,
        mailbox: message.mailbox,
        threadId: message.threadKey,
        occurredAt: message.occurredAt,
        counterpartyClass: message.counterpartyClass,
        identity,
      });
  // A loop id is only trusted when bookkeeping finished: after a budget timeout the substrate may
  // still be choosing a successor of a closed loop, so the Situation carries no loop rather than a
  // wrong one (the next event on the counterparty repairs it).
  const loopId = loop.error ? null : asString(loop.loop_id) || null;

  if (isHistoryOnlyEvent(event)) {
    // History: the loop is on the graph, nothing is queued and nothing is shown.
    return {
      ...subjectBase,
      admitted: false,
      skip_reason: "history_only",
      history_only: true,
      direction: message.direction,
      loop,
      input_events: [
        inputEvent(
          message,
          message.direction === "outbound"
            ? platform === "alibaba"
              ? "alibaba_our_send"
              : "our_send"
            : platform === "alibaba"
              ? "alibaba_message"
              : "message_admitted",
          loopId,
          canonicalSubjectId,
          `history: ${message.supplier} ${topic}: ${message.subject || message.text.slice(0, 80)}`,
          false,
        ),
      ],
    };
  }

  if (message.direction === "outbound") {
    // Our own send flips the ball to them and starts their clock; nothing to investigate.
    return {
      ...subjectBase,
      admitted: false,
      skip_reason: "outbound_history_only",
      loop,
      input_events: [
        inputEvent(
          message,
          platform === "alibaba" ? "alibaba_our_send" : "our_send",
          loopId,
          canonicalSubjectId,
          `our send to ${message.supplier}: ${message.subject}`,
          false,
        ),
      ],
    };
  }

  const events: MoonSleepSupplyInputEvent[] = [];
  if (!message.registered) {
    events.push(
      inputEvent(
        message,
        "new_sender_seen",
        loopId,
        canonicalSubjectId,
        `new sender ${message.counterpartyContact} (${message.counterpartyClass}): ${message.subject}`,
        false,
      ),
    );
  }
  events.push(
    inputEvent(
      message,
      platform === "alibaba" ? "alibaba_message" : "message_admitted",
      loopId,
      canonicalSubjectId,
      `${message.supplier} ${topic}: ${message.subject || message.text.slice(0, 80)}`,
      true,
    ),
  );

  // One email captured in two of our mailboxes is two Records and one Logical Message: the
  // Situation is keyed by the Logical Message so it is queued once (Alibaba has no such copy).
  const admissionKey = message.logicalMessageId ?? recordId;
  const situationInput = {
    source_record_id: recordId,
    logical_message_id: message.logicalMessageId,
    platform,
    supplier: message.supplier,
    counterparty_class: situationClass,
    counterparty_contact: message.counterpartyContact,
    counterparty_entity_id: counterpartyEntityId,
    registered_sender: message.registered,
    loop_id: loopId,
    place: message.place,
    canonical_subject_id: canonicalSubjectId,
    subject_inherited: inherited.fromRecordId !== null,
    subject_inherited_from: inherited.fromRecordId,
    topic,
    refs,
    thread: {
      platform,
      thread_id: message.providerThreadId,
      conversation_id: message.threadKey,
      connection_id: message.connectionId,
      mailbox: message.mailbox,
    },
    loop_evidence: {
      record_id: recordId,
      payload_sha256: message.payloadSha256,
      platform,
      direction: "inbound",
      mailbox: message.mailbox,
      thread_id: message.threadKey,
      counterparty_email: message.counterpartyContact,
      counterparty_class: message.counterpartyClass,
      subject: (message.subject || "(no subject)").slice(0, 200),
      occurred_at: message.occurredAt,
    },
  };
  const admission = await admitMoonSleepInput(ctx, {
    key: `moonsleep:supply-situation:${MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION}:${admissionKey}`,
    actor: agentEntityId,
    profile: MOONSLEEP_SUPPLY_LOOP_PROFILE,
    inputs: MOONSLEEP_SUPPLY_INPUTS_PROFILE,
    place: Boolean(message.place),
    trigger: "moonsleep_supply_message_admitted",
    input: situationInput,
  });
  if (!admission.admitted) {
    return {
      ...subjectBase,
      admitted: false,
      skip_reason: "already_admitted",
      loop,
      input_events: events,
    };
  }
  return {
    ...subjectBase,
    admitted: true,
    registered_sender: message.registered,
    loop,
    input_events: events,
    situation_job_run_id: admission.situationRunId,
    situation_job_replayed: admission.replayed,
  };
}

export async function executeMoonSleepSupplyIntake(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const events = eventsFromInput(asObject(ctx.input));
  if (events.length > 1) {
    return fanOutEvents(ctx, events);
  }
  return processIntakeEvent(ctx, events[0]);
}

/** Thread history carried into the Situation as references (bodies are read by the turn through inspect). */
const SITUATION_THREAD_LIMIT = 40;
// An Alibaba file post is up to three Records (the message and its attachment rows); they fold
// into one thread entry, so the raw read is wider than the entries kept.
const SITUATION_THREAD_RAW_LIMIT_ALIBABA = 120;
// A full page needs another read to prove the instant ended, even at an exact fit.
const SITUATION_INSTANT_ROWS = 60;
const SITUATION_INSTANT_MAX_PAGES = 10;
// An older message's own context inside the thread limit: the entries at and before it.
const SITUATION_CONTEXT_ENTRIES = 20;

/** The Situation's class: a loop class, or "place" for a Place's mail (which opens no loop). */
export type MoonSleepSupplySituationClass = MoonSleepSupplyCounterpartyClass | "place";

export type MoonSleepSupplySituation = {
  supplier: string;
  counterparty_class: MoonSleepSupplySituationClass;
  /** The Place whose mail this is (LA Pillow, Borden), else null. */
  place: MoonSleepSupplyPlace | null;
  counterparty_contact: string;
  counterparty_entity_id: string;
  registered_sender: boolean;
  loop_id: string | null;
  canonical_subject_id: string;
  topic: MoonSleepSupplyTopic;
  refs: MoonSleepSupplySubjectRef[];
  triggering_record_id: string;
  thread: {
    platform: string;
    thread_id: string | null;
    conversation_id: string | null;
    connection_id: string | null;
    mailbox: string | null;
  };
  subject_inherited: boolean;
  subject_inherited_from: string | null;
  thread_records: Array<{
    record_id: string;
    timestamp: number | null;
    sender: string;
    /** Who spoke, for a human reader: the captured contact name, else the address' local part. */
    speaker: string;
    direction: string;
    subject: string;
    /** The first line of the body, bounded; the agent reads full bodies through inspect. */
    excerpt: string;
    /** What the message carries, for the reader to open with inspect focus=attachment. */
    attachments: Array<{
      id: string;
      /** The Record that holds the file: on Alibaba an attachment row of the post, not the message. */
      record_id: string;
      filename: string | null;
      content_type: string | null;
      byte_count: number | null;
    }>;
    /** Every attachment on the message, listed or not. */
    attachment_count: number;
  }>;
  affected_loops: Record<string, unknown>[];
  loop_evidence: Record<string, unknown> | null;
  /** The agent's inputs when this Situation was sealed; every attempt of the turn uses this snapshot. */
  inputs: SupplyInputsHealth;
  evidence_cutoff: string | null;
};

function unavailable(reason: string): Record<string, unknown>[] {
  return [{ status: "unavailable", reason }];
}

async function readAffectedLoops(
  ctx: JobScriptContext,
  loopId: string,
): Promise<Record<string, unknown>[]> {
  try {
    const state = await readLoopState(ctx.invoke, MOONSLEEP_SUPPLY_LOOP_PROFILE, loopId);
    if (!state) {
      return unavailable(`loop ${loopId} has no state facet yet`);
    }
    return [
      {
        loop_id: state.loop_id,
        ball: state.ball,
        state: state.state,
        counterparty_class: state.counterparty_class,
        opened_at: state.opened_at,
        last_event_at: state.last_event_at,
        inbound_count: state.inbound_count,
        outbound_count: state.outbound_count,
        last_triage: state.last_triage,
        waiting_since: state.waiting_since,
      },
    ];
  } catch (error) {
    return unavailable(
      `loop state failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Who spoke, for a human reader: the captured name (never the conversation's own name), else us or the supplier on Alibaba, else the address' local part. */
function speakerOf(record: SupplyRecord): string {
  const sender = asString(record.sender_contact_id);
  const meta = asObject(record.metadata);
  const conversationId = asString(record.container_id) || asString(record.thread_id);
  const contacts = asArray(meta.adapter_contacts).map((row) => asObject(row));
  const conversationName = asString(
    contacts.find((row) => asString(row.sender_id) === conversationId)?.sender_name,
  );
  const captured = asObject(asObject(asObject(record.payload).source_metadata).sender);
  const named =
    (asString(captured.id) === sender ? asString(captured.name) : "") ||
    asString(contacts.find((row) => asString(row.sender_id) === sender)?.sender_name) ||
    asString(record.sender_name);
  const personName = named && named !== conversationName ? named : "";
  if (asString(record.platform) === "alibaba") {
    return alibabaSpeakerLabel({ sender, conversationId, capturedName: personName });
  }
  if (personName) {
    return personName;
  }
  if (sender.includes("@")) {
    return sender.split("@")[0] ?? sender;
  }
  return sender;
}

const SITUATION_ATTACHMENTS_PER_MESSAGE = 8;

/** The attachments a Record carries (payload.attachments[]): id, name, type, size, and the content hash that tells a re-extraction from another file. */
function attachmentsOf(record: SupplyRecord): Array<{
  id: string;
  filename: string | null;
  content_type: string | null;
  byte_count: number | null;
  content_sha256: string | null;
}> {
  return asArray(asObject(record.payload).attachments)
    .map((row) => asObject(row))
    .map((row) => {
      const artifact = asObject(asObject(row.metadata).artifact);
      return {
        id: asString(row.id) || asString(artifact.attachment_id),
        filename: asString(row.filename) || null,
        content_type: asString(row.content_type) || null,
        byte_count: typeof row.byte_count === "number" ? row.byte_count : null,
        content_sha256:
          asString(row.content_sha256) ||
          asString(artifact.revision_content_sha256) ||
          asString(artifact.sha256) ||
          null,
      };
    })
    .filter((row) => row.id);
}

/** The first non-blank body line, bounded (Gmail content carries a header block before a blank line). */
function excerptOf(record: SupplyRecord): string {
  const text = asString(record.content);
  const body =
    text.toLowerCase().startsWith("subject:") && text.includes("\n\n")
      ? text.slice(text.indexOf("\n\n") + 2)
      : text;
  const line =
    body
      .split("\n")
      .map((entry) => entry.trim())
      .find(Boolean) ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** The thread's Records, newest first, as references: id, time, sender, direction, subject. */
async function readThreadRecords(
  ctx: JobScriptContext,
  thread: MoonSleepSupplySituation["thread"],
  trigger: SupplyRecord,
): Promise<MoonSleepSupplySituation["thread_records"]> {
  const triggeringRecordId = asString(trigger.id);
  if (!thread.thread_id) {
    return [];
  }
  const placeholder: MoonSleepSupplySituation["thread_records"][number] = {
    record_id: triggeringRecordId,
    timestamp: null,
    sender: "",
    speaker: "",
    direction: "inbound",
    subject: "",
    excerpt: "",
    attachments: [],
    attachment_count: 0,
  };
  try {
    const alibaba = thread.platform === "alibaba";
    const latest = await readThreadWindow(ctx, thread, null);
    const latestRows = threadEntriesOf(latest, alibaba);
    let kept = latestRows.slice(0, SITUATION_THREAD_LIMIT);
    // An older message (a backfill, a re-read, a capture that arrived late) is read in its own
    // context: the window ENDING at its instant, beside the latest window (what came after).
    // 2026-09-23: a re-read of Surewal's 9/18 schedule saw only the group thread's newest 120 rows,
    // the message itself as a blank placeholder, and never its PDF. Whether the message needs it is
    // decided on the entries kept, not the raw read (Codex on #917: a trigger at entry 46 of a
    // 120-row read was cut to a placeholder). A failed context read keeps the latest window.
    const anchorTimestamp = Number(trigger.timestamp) || null;
    if (anchorTimestamp !== null && !kept.some((row) => row.record_id === triggeringRecordId)) {
      let anchored: SupplyRecord[] = [];
      try {
        anchored = await readThreadWindow(ctx, thread, anchorTimestamp);
      } catch (error) {
        ctx.log.warn(
          `supply Situation context read failed; keeping the latest window: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      kept = contextAndLatest(
        threadEntriesOf(mergeRecordsById(latest, anchored), alibaba),
        anchorTimestamp,
        triggeringRecordId,
      );
    }
    if (!kept.some((row) => row.record_id === triggeringRecordId)) {
      kept.unshift(placeholder);
    }
    return kept.toSorted((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  } catch (error) {
    ctx.log.warn(
      `supply Situation thread read failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [placeholder];
  }
}

/** One entry per post, newest first: an Alibaba file post's attachment rows fold into their message. */
function threadEntriesOf(
  records: readonly SupplyRecord[],
  alibaba: boolean,
): MoonSleepSupplySituation["thread_records"] {
  // One entry per post: an Alibaba file post's attachment rows fold into their message, and the
  // message lists their files under the Record that holds each one.
  const folded = foldAlibabaAttachmentRecords(records);
  return folded
    .map((entry) => {
      const row = entry.record;
      // One file once: re-extractions share the attachment id or the content hash.
      const files = foldedAttachments(entry, attachmentsOf, (file) => file.content_sha256).map(
        ({ content_sha256: _contentSha256, ...file }) => file,
      );
      const sender = asString(row.sender_contact_id);
      return {
        record_id: asString(row.id),
        timestamp: Number(row.timestamp) || null,
        sender,
        speaker: speakerOf(row),
        // The Alibaba capture flags every group post incoming; whose post it is comes from the sender.
        direction: alibaba
          ? isOurAlibabaSender(sender)
            ? "outbound"
            : "inbound"
          : moonSleepMessageDirection(row),
        subject: asString(metadataValue(row, "subject")).slice(0, 200),
        excerpt: isAlibabaAttachmentRecord(row)
          ? alibabaAttachmentRowText(asString(row.content)).slice(0, 160)
          : excerptOf(row),
        attachments: files.slice(0, SITUATION_ATTACHMENTS_PER_MESSAGE),
        attachment_count: files.length,
      };
    })
    .filter((row) => row.record_id)
    .toSorted((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
}

/**
 * One raw window of the thread, newest first: the latest rows, or (`endingAt`) the rows at and
 * before that instant. A full Alibaba window can cut its oldest post between the message and its
 * attachment rows: that instant is read whole (the `before` cursor is a row comparison, so a cursor
 * AT the instant plus after_timestamp keeps exactly its rows), so no entry reports fewer files than
 * it has.
 */
async function readThreadWindow(
  ctx: JobScriptContext,
  thread: MoonSleepSupplySituation["thread"],
  endingAt: number | null,
): Promise<SupplyRecord[]> {
  const alibaba = thread.platform === "alibaba";
  const rawLimit = alibaba ? SITUATION_THREAD_RAW_LIMIT_ALIBABA : SITUATION_THREAD_LIMIT;
  const listed = await ctx.invoke<{ records?: unknown[] }>("records.list", {
    platform: thread.platform,
    thread_id: thread.thread_id,
    limit: rawLimit,
    ...(endingAt === null
      ? {}
      : {
          before_timestamp: endingAt,
          before_received_at: Number.MAX_SAFE_INTEGER,
          before_id: "~",
        }),
  });
  if (!Array.isArray(listed.records)) {
    throw new Error("records.list returned an invalid thread window");
  }
  const windowRecords = listed.records.map((row) => asObject(row) as SupplyRecord);
  if (!alibaba || windowRecords.length < rawLimit) {
    return mergeRecordsById(windowRecords);
  }

  const instant = await readAlibabaBoundary(ctx, thread, windowRecords);
  return mergeRecordsById(windowRecords, instant);
}

async function readAlibabaBoundary(
  ctx: JobScriptContext,
  thread: MoonSleepSupplySituation["thread"],
  windowRecords: readonly SupplyRecord[],
): Promise<SupplyRecord[]> {
  const cutInstant = oldestInstantOf(windowRecords);
  if (cutInstant === null || !Number.isSafeInteger(cutInstant)) {
    throw new Error("Alibaba thread window has no valid boundary timestamp");
  }
  // records.list orders by (timestamp, received_at, id) descending. Keep the repair
  // separate until a short page proves it complete. Overlap with the window is expected.
  const instant = new Map<string, SupplyRecord>();
  let before = { timestamp: cutInstant, received_at: Number.MAX_SAFE_INTEGER, id: "~" };
  for (let page = 0; page < SITUATION_INSTANT_MAX_PAGES; page += 1) {
    const { records } = await ctx.invoke<{ records?: unknown }>("records.list", {
      platform: thread.platform,
      thread_id: thread.thread_id,
      after_timestamp: cutInstant,
      before_timestamp: cutInstant,
      before_received_at: before.received_at,
      before_id: before.id,
      limit: SITUATION_INSTANT_ROWS,
    });
    if (!Array.isArray(records) || records.length > SITUATION_INSTANT_ROWS) {
      throw new Error("Invalid Alibaba boundary page");
    }
    for (const row of records) {
      const record = asObject(row);
      if (record.timestamp !== cutInstant) {
        throw new Error("Alibaba boundary row has the wrong timestamp");
      }
      if (!hasRecordCursor(record)) {
        throw new Error("Invalid Alibaba boundary cursor");
      }
      if (instant.has(record.id) || compareRecordCursors(record, before) >= 0) {
        throw new Error("Alibaba boundary cursor did not advance");
      }
      instant.set(record.id, record);
      before = record;
    }
    if (records.length < SITUATION_INSTANT_ROWS) {
      const omitted = windowRecords.some(
        (row) => row.timestamp === cutInstant && !instant.has(asString(row.id)),
      );
      if (omitted) {
        throw new Error("Alibaba boundary read omitted rows from the thread window");
      }
      return [...instant.values()];
    }
  }
  throw new Error("Alibaba boundary read exhausted its page budget");
}

/**
 * An older message's Situation: the entries at and before it (its context, the message first),
 * then the newest entries after it, within the one thread limit.
 */
function contextAndLatest<T extends { record_id: string; timestamp: number | null }>(
  newestFirst: readonly T[],
  anchorTimestamp: number,
  triggeringRecordId: string,
): T[] {
  // The message itself first, whatever else shares its instant (Codex on #917: 21 posts of one
  // millisecond pushed it out of a 20-entry context).
  const trigger = newestFirst.filter((row) => row.record_id === triggeringRecordId);
  const context = [
    ...trigger,
    ...newestFirst
      .filter(
        (row) => row.record_id !== triggeringRecordId && (row.timestamp ?? 0) <= anchorTimestamp,
      )
      .slice(0, SITUATION_CONTEXT_ENTRIES - trigger.length),
  ];
  const inContext = new Set(context.map((row) => row.record_id));
  const after = newestFirst
    .filter((row) => !inContext.has(row.record_id))
    .slice(0, SITUATION_THREAD_LIMIT - context.length);
  return [...context, ...after];
}

/**
 * Seal one supply Situation: references only (the triggering Record, the thread's Records, the
 * loop's state, the extracted references and topic) and queue the turn when a turn job is
 * registered. Until A.1 PR 2 lands the turn, the Situation is sealed and returned with
 * `queued: false`, so the input set can be measured end to end without a model in the loop.
 */
export async function executeMoonSleepSupplySituation(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const triggeringRecordId = asString(input.source_record_id);
  const supplier = asString(input.supplier);
  const counterpartyEntityId = asString(input.counterparty_entity_id);
  if (!triggeringRecordId || !supplier || !counterpartyEntityId) {
    throw nonRetryable(
      "supply Situation builder requires source_record_id, supplier and counterparty_entity_id",
    );
  }
  // A deliberate re-read (a message read again on new code, to score it) asks for a turn of its
  // own. Without it an unchanged Situation queues under the key of its earlier reading, which the
  // store answers with that reading or refuses outright (same key, another request).
  // Any supplied value must be a valid token: a malformed one silently read as "no re-read" would
  // queue under the earlier reading's key and answer with that reading.
  const rereadInput = input.reread;
  if (
    rereadInput !== undefined &&
    rereadInput !== null &&
    (typeof rereadInput !== "string" || !MOONSLEEP_SUPPLY_REREAD_TOKEN.test(rereadInput))
  ) {
    throw nonRetryable("supply Situation reread must be 1-64 characters of A-Z a-z 0-9 . _ : -");
  }
  const reread = typeof rereadInput === "string" ? rereadInput : "";
  const record = await readRecord(ctx, triggeringRecordId);
  const thread = asObject(input.thread);
  const situationThread = {
    platform: asString(thread.platform) || asString(record.platform),
    thread_id: asString(thread.thread_id) || null,
    conversation_id: asString(thread.conversation_id) || null,
    connection_id: asString(thread.connection_id) || null,
    mailbox: asString(thread.mailbox) || null,
  };
  const loopId = asString(input.loop_id) || null;
  const loopEvidence = asObject(input.loop_evidence);
  const counterpartyClass = asString(input.counterparty_class);
  const [threadRecords, affectedLoops, inputs] = await Promise.all([
    readThreadRecords(ctx, situationThread, record),
    loopId
      ? readAffectedLoops(ctx, loopId)
      : unavailable("No loop was recorded for this admission."),
    readMoonSleepSupplyInputs(ctx),
  ]);
  const situation: MoonSleepSupplySituation = {
    supplier,
    counterparty_class:
      counterpartyClass === "place"
        ? "place"
        : (MOONSLEEP_SUPPLY_LOOP_PROFILE.counterpartyClasses as readonly string[]).includes(
              counterpartyClass,
            )
          ? (counterpartyClass as MoonSleepSupplyCounterpartyClass)
          : "unknown",
    place: (MOONSLEEP_SUPPLY_PLACES as readonly string[]).includes(asString(input.place))
      ? (asString(input.place) as MoonSleepSupplyPlace)
      : null,
    counterparty_contact: asString(input.counterparty_contact),
    counterparty_entity_id: counterpartyEntityId,
    registered_sender: input.registered_sender === true,
    loop_id: loopId,
    canonical_subject_id: asString(input.canonical_subject_id),
    subject_inherited: input.subject_inherited === true,
    subject_inherited_from: asString(input.subject_inherited_from) || null,
    topic: (MOONSLEEP_SUPPLY_TOPICS as readonly string[]).includes(asString(input.topic))
      ? (asString(input.topic) as MoonSleepSupplyTopic)
      : "general",
    refs: asArray(input.refs)
      .map((row) => asObject(row))
      .filter((row) => asString(row.type) && asString(row.value))
      .map(
        (row) =>
          ({ type: asString(row.type), value: asString(row.value) }) as MoonSleepSupplySubjectRef,
      ),
    triggering_record_id: triggeringRecordId,
    thread: situationThread,
    thread_records: threadRecords,
    affected_loops: affectedLoops,
    loop_evidence: Object.keys(loopEvidence).length > 0 ? loopEvidence : null,
    inputs,
    evidence_cutoff: ctx.now.toISOString(),
  };
  const situationDigest = canonicalJsonSha256({ ...situation, evidence_cutoff: null });
  const turnJobId = asString(asObject(ctx.job.config).turn_job_id);
  if (!turnJobId) {
    return {
      ok: true,
      admitted: true,
      queued: false,
      reason: "no turn job registered yet; the supply turn lands with A.1 PR 2",
      supplier,
      loop_id: loopId,
      canonical_subject_id: situation.canonical_subject_id,
      topic: situation.topic,
      thread_record_count: situation.thread_records.length,
      situation_digest: situationDigest,
      situation,
    };
  }
  // The payload under the idempotency key never carries the clock: an identical retry must be an
  // identical payload, so the seal time stays out of what the turn is queued with (the turn run's
  // own created_at is the cutoff it works from).
  const turnInvoke = {
    job_id: turnJobId,
    trigger_source: reread
      ? "moonsleep_supply_situation_reread"
      : "moonsleep_supply_situation_ready",
    input: {
      situation: { ...situation, evidence_cutoff: null },
      situation_digest: situationDigest,
    },
    max_attempts: 1,
    idempotency_key: `moonsleep:supply-turn:${MOONSLEEP_SUPPLY_INPUTS_POLICY_VERSION}:${triggeringRecordId}:${situationDigest.slice(0, 16)}${reread ? `:reread:${reread}` : ""}`,
  };
  type TurnInvoked = { run?: { id?: unknown }; replayed?: unknown };
  let invoked: TurnInvoked;
  try {
    invoked = await ctx.invoke<TurnInvoked>("jobs.invoke", {
      ...turnInvoke,
      // One turn job at a time per loop: a loop's turns wait on its child session; loops run
      // beside each other (the manager's own turns serialize on the manager session).
      serialization_key: moonSleepSupplyTurnSerializationKey(loopId),
    });
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    // The key is part of the admission: a Situation replayed for a turn queued under the earlier
    // single key (before turns serialized per loop), or before turns carried a key at all, no
    // longer matches. The identical earlier request does, and returns that run.
    try {
      invoked = await ctx.invoke<TurnInvoked>("jobs.invoke", {
        ...turnInvoke,
        serialization_key: MOONSLEEP_SUPPLY_TURN_SERIALIZATION_KEY,
      });
    } catch (previousError) {
      if (!isIdempotencyPayloadMismatch(previousError)) {
        throw previousError;
      }
      try {
        invoked = await ctx.invoke<TurnInvoked>("jobs.invoke", turnInvoke);
      } catch (unserializedError) {
        if (!isIdempotencyPayloadMismatch(unserializedError)) {
          throw unserializedError;
        }
        // Every form of the key is held by another request: another Situation run (or an earlier
        // attempt of this one) queued the turn for this exact Situation, since the key carries its
        // digest and a worker's request names its attempt. That turn stands; a deliberate re-read
        // carries a reread token.
        ctx.log.warn(
          `supply Situation ${ctx.run.id}: the turn for ${triggeringRecordId} (digest ${situationDigest.slice(0, 16)}) is already admitted`,
        );
        invoked = { replayed: true };
      }
    }
  }
  return {
    ok: true,
    admitted: true,
    queued: true,
    supplier,
    loop_id: loopId,
    canonical_subject_id: situation.canonical_subject_id,
    topic: situation.topic,
    thread_record_count: situation.thread_records.length,
    situation_digest: situationDigest,
    turn_job_run_id: asString(invoked.run?.id) || null,
    turn_job_replayed: invoked.replayed === true,
    reread: reread || null,
  };
}
