import { mailHandler, type JobScriptContext, type DerivedRecordLookupRequest } from "./runtime.js";
import {
  contactFormRelay,
  isMoonSleepInternalEmail,
  isAutomatedSenderEmail,
  isWeb3FormsRelayAddress,
} from "./mail-addresses.js";
import { sha256 } from "./mail-evidence.js";
import {
  MOONSLEEP_COMMUNICATION_PROJECTOR_JOB_NAME,
  MOONSLEEP_COMMUNICATION_CORRECTION_PLATFORM,
  MOONSLEEP_COMMUNICATION_CORRECTION_RECORD_FAMILY,
  MOONSLEEP_COMMUNICATION_PROJECTOR_MAX_CORRECTIONS,
  MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_ID,
  MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
} from "./moonsleep-communication-projector-contract.js";
import {
  MOONSLEEP_COMMUNICATION_TAGS,
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID,
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
  type MoonSleepCommunicationTag,
} from "./moonsleep-gmail-classifier-contract.js";
import {
  isMoonSleepAutomaticReplyRecord,
  isMoonSleepGmailMessageRecord,
  isMoonSleepGmailMessageSourceRecordId,
} from "./moonsleep-gmail-classifier.js";

export type MoonSleepCommunicationRuntimeRecord = {
  id?: unknown;
  platform?: unknown;
  source_record_type?: unknown;
  content?: unknown;
  recipients?: unknown;
  sender_contact_id?: unknown;
  receiver_contact_id?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  connection_id?: unknown;
  thread_id?: unknown;
  sender_entity_id?: unknown;
  payload?: unknown;
  metadata?: unknown;
};

type RuntimeRecord = MoonSleepCommunicationRuntimeRecord;

type CommunicationObservationResult = {
  created?: unknown;
  replayed?: unknown;
  became_current?: unknown;
  observation_id?: unknown;
};

type ClassifierTag = {
  tag: MoonSleepCommunicationTag;
  confidence: number;
  rationale: string;
};

type TagCorrection = {
  recordId: string;
  action: "add" | "remove";
  tag: MoonSleepCommunicationTag;
  actorId: string;
  observedAt: string;
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function moonSleepCommunicationProjectionAssertionIdentity(params: {
  sourceRecordId: string;
  classifierRecordId: string;
  correctionRecordIds: string[];
}): string {
  const correctionDigest = sha256(params.correctionRecordIds.join("\n"));
  return sha256(
    [
      MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_ID,
      MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
      params.sourceRecordId,
      params.classifierRecordId,
      correctionDigest,
    ].join("\n"),
  );
}

function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

function normalizeEmail(value: string): string | null {
  const candidate = value.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(candidate)
    ? candidate
    : null;
}

function addressesFromValue(value: unknown): string[] {
  const texts: string[] = [];
  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      texts.push(item);
      return;
    }
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (item && typeof item === "object") {
      Object.values(item as Record<string, unknown>).forEach(visit);
    }
  };
  visit(value);
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/giu)) {
      const normalized = normalizeEmail(match[0]);
      if (normalized) {
        found.add(normalized);
      }
    }
  }
  return [...found].toSorted();
}

function isMoonSleepOperatorAddress(email: string): boolean {
  return email.endsWith("@moonsleep.co") || email === "tyler@intent-systems.com";
}

function normalizeMessageId(value: unknown): string | null {
  const candidate = asString(value).replace(/[\r\n\t ]+/gu, "");
  if (!candidate) {
    return null;
  }
  const inner =
    candidate.startsWith("<") && candidate.endsWith(">") ? candidate.slice(1, -1) : candidate;
  if (!inner || /[<>\s]/u.test(inner)) {
    return null;
  }
  return `<${inner}>`;
}

function referenceMessageIds(value: unknown): string[] {
  const text = asString(value);
  if (!text) {
    return [];
  }
  const bracketed = text.match(/<[^<>\s]+>/gu) ?? [];
  const values = bracketed.length > 0 ? bracketed : text.split(/\s+/u);
  return values.map(normalizeMessageId).filter((row): row is string => Boolean(row));
}

function metadataValue(record: RuntimeRecord, field: string): unknown {
  const metadata = asObject(record.metadata);
  const headers = asObject(metadata.headers);
  const payload = asObject(record.payload);
  return metadata[field] ?? headers[field] ?? payload[field];
}

/** Every address a message went to: its recipients and its to and cc headers. */
export function moonSleepMessageRecipients(record: RuntimeRecord): string[] {
  return addressesFromValue({
    recipients: record.recipients,
    to: metadataValue(record, "to"),
    cc: metadataValue(record, "cc"),
  });
}

export function moonSleepMessageDirection(
  record: RuntimeRecord,
): "inbound" | "outbound" | "unknown" {
  const direction = asString(metadataValue(record, "direction"));
  if (direction === "inbound" || direction === "outbound") {
    return direction;
  }

  const sender = normalizeEmail(asString(record.sender_contact_id));
  const receiver = normalizeEmail(asString(record.receiver_contact_id));
  const recipients = moonSleepMessageRecipients(record);
  if (
    sender &&
    !isMoonSleepOperatorAddress(sender) &&
    ((receiver && isMoonSleepOperatorAddress(receiver)) ||
      recipients.some(isMoonSleepOperatorAddress))
  ) {
    return "inbound";
  }
  if (
    sender &&
    isMoonSleepOperatorAddress(sender) &&
    recipients.some((email) => !isMoonSleepOperatorAddress(email))
  ) {
    return "outbound";
  }
  return "unknown";
}

/** Tyler's mailbox, and Casey's two: her send that copies his hands a conversation to him. */
export const MOONSLEEP_TYLER_MAILBOX = "tyler@moonsleep.co";
export const MOONSLEEP_CASEY_MAILBOXES: ReadonlySet<string> = new Set([
  "casey@moonsleep.co",
  "hello@moonsleep.co",
]);

/**
 * Tyler's mailbox when this record is Casey handing a conversation to him: her send from casey@ or
 * hello@ to the customer with tyler@ in to or cc ("Hi Kellie! Adding Tyler to help get that canceled
 * and refunded for you!"). It is not an answer: Tyler follows up, and only his send answers (CS-P47 as
 * amended 2026-09-23; Tyler: Casey keeps forwarding customers to him). Null for every other record.
 */
export function moonSleepHandoffMailbox(record: RuntimeRecord): string | null {
  if (moonSleepMessageDirection(record) !== "outbound") {
    return null;
  }
  const sender = normalizeEmail(asString(record.sender_contact_id));
  if (!sender || !MOONSLEEP_CASEY_MAILBOXES.has(sender)) {
    return null;
  }
  return moonSleepMessageRecipients(record).includes(MOONSLEEP_TYLER_MAILBOX)
    ? MOONSLEEP_TYLER_MAILBOX
    : null;
}

// workers/contact-form writes the first three fields. Never search the free text or
// quoted mail for a customer. A submitted address is a transport anchor only.
function websiteFormParticipant(
  record: RuntimeRecord,
  relay: NonNullable<ReturnType<typeof contactFormRelay>>,
): string | null {
  function submittedAddress(text: string) {
    const [name, email, topic, blank] = text.split(/\r?\n/u, 4);
    const expected =
      relay === "moonsleep"
        ? /^topic:[ \t]*\S/iu.test(topic ?? "") && blank === ""
        : /^message[ \t]*:/iu.test(topic ?? "");
    if (!expected || !/^name[ \t]*:[ \t]*\S/iu.test(name ?? "")) {
      return null;
    }
    return normalizeEmail(email?.match(/^email[ \t]*:(.*)$/iu)?.[1] ?? "");
  }
  const body = asString(metadataValue(record, "body_text"));
  const content = asString(record.content).replace(/^Subject:[^\r\n]*\r?\n\r?\n/iu, "");
  const address = submittedAddress(body || content);
  if (
    !address ||
    address.length > 254 ||
    address.startsWith(".") ||
    address.includes(".@") ||
    address.includes("..") ||
    !address.split("@")[1]?.includes(".") ||
    /(?:@-|[.]-|-[.])/u.test(address) ||
    isMoonSleepInternalEmail(address) ||
    isAutomatedSenderEmail(address)
  ) {
    return null;
  }
  // The rendered Record may also contain the generated fields. A discrepancy
  // is evidence to review, never a reason to choose one of two addresses.
  if (body && /^name[ \t]*:/iu.test(content) && submittedAddress(content) !== address) {
    return null;
  }
  // Older captures omit Reply-To. Check every saved copy, including original
  // header casing. One whole mailbox must agree with the submitted field.
  const metadata = asObject(record.metadata);
  const payload = asObject(record.payload);
  for (const fields of [metadata, asObject(metadata.headers), payload, asObject(payload.headers)]) {
    for (const [key, header] of Object.entries(fields)) {
      if (!/^reply[-_]?to$/iu.test(key) || header == null || header === "") {
        continue;
      }
      const value = asString(header);
      const mailbox = value.match(/^[^<>@\r\n]*<([^<>]+)>$/u)?.[1] ?? value;
      if (normalizeEmail(mailbox) !== address) {
        return null;
      }
    }
  }
  return address;
}

export function moonSleepExternalParticipantEmail(record: RuntimeRecord): string | null {
  const direction = moonSleepMessageDirection(record);
  const sender = normalizeEmail(asString(record.sender_contact_id));
  const relay = contactFormRelay(sender);
  if (relay) {
    return direction === "inbound" ? websiteFormParticipant(record, relay) : null;
  }
  if (direction === "inbound" && sender && !isMoonSleepOperatorAddress(sender)) {
    return sender;
  }
  const recipients = addressesFromValue(record.recipients).filter(
    (email) => !isMoonSleepOperatorAddress(email),
  );
  if (direction === "outbound" && recipients.length === 1) {
    return recipients[0] ?? null;
  }
  const metadataRecipients = addressesFromValue({
    to: metadataValue(record, "to"),
    cc: metadataValue(record, "cc"),
  }).filter((email) => !isMoonSleepOperatorAddress(email));
  return metadataRecipients.length === 1 ? (metadataRecipients[0] ?? null) : null;
}

export function isMoonSleepGmailDraft(record: RuntimeRecord): boolean {
  const labelIds = metadataValue(record, "label_ids");
  return (
    metadataValue(record, "gmail_draft_label") === true ||
    asString(metadataValue(record, "direction")) === "draft" ||
    (Array.isArray(labelIds) && labelIds.some((value) => asString(value) === "DRAFT"))
  );
}

function classifierTags(classification: Record<string, unknown>): ClassifierTag[] {
  const rows = Array.isArray(classification.tags) ? classification.tags : [];
  const tags: ClassifierTag[] = [];
  for (const row of rows) {
    const value = asObject(row);
    const tag = asString(value.tag) as MoonSleepCommunicationTag;
    if (!MOONSLEEP_COMMUNICATION_TAGS.includes(tag)) {
      continue;
    }
    const confidence = typeof value.confidence === "number" ? value.confidence : 0;
    tags.push({
      tag,
      confidence: Math.min(1, Math.max(0, confidence)),
      rationale: asString(value.rationale),
    });
  }
  return tags.toSorted((left, right) => left.tag.localeCompare(right.tag));
}

async function readRecord(ctx: JobScriptContext, id: string): Promise<RuntimeRecord> {
  const value = await ctx.invoke<{ record?: RuntimeRecord }>("records.get", { id });
  if (!value.record || asString(value.record.id) !== id) {
    throw nonRetryable(`record is unavailable: ${id}`);
  }
  return value.record;
}

async function readCorrections(
  ctx: JobScriptContext,
  sourceRecordId: string,
  ids: string[],
): Promise<TagCorrection[]> {
  if (ids.length > MOONSLEEP_COMMUNICATION_PROJECTOR_MAX_CORRECTIONS) {
    throw nonRetryable(
      `correction_record_ids exceeds ${MOONSLEEP_COMMUNICATION_PROJECTOR_MAX_CORRECTIONS}`,
    );
  }
  if (new Set(ids).size !== ids.length) {
    throw nonRetryable("correction_record_ids must not contain duplicates");
  }
  const corrections: TagCorrection[] = [];
  for (const id of ids) {
    const record = await readRecord(ctx, id);
    const payload = asObject(record.payload);
    const action = asString(payload.action);
    const tag = asString(payload.tag) as MoonSleepCommunicationTag;
    const observedAt = asString(payload.observed_at);
    const actorId = asString(payload.actor_id);
    if (
      asString(record.platform) !== MOONSLEEP_COMMUNICATION_CORRECTION_PLATFORM ||
      asString(payload.record_family) !== MOONSLEEP_COMMUNICATION_CORRECTION_RECORD_FAMILY ||
      asString(payload.source_record_id) !== sourceRecordId ||
      (action !== "add" && action !== "remove") ||
      !MOONSLEEP_COMMUNICATION_TAGS.includes(tag) ||
      !actorId ||
      !observedAt ||
      !Number.isFinite(Date.parse(observedAt))
    ) {
      throw nonRetryable(`invalid MoonSleep tag correction record: ${id}`);
    }
    corrections.push({ recordId: id, action, tag, actorId, observedAt });
  }
  return corrections.toSorted(
    (left, right) =>
      left.observedAt.localeCompare(right.observedAt) ||
      left.recordId.localeCompare(right.recordId),
  );
}

function effectiveTags(
  baseline: ClassifierTag[],
  corrections: TagCorrection[],
): { tags: MoonSleepCommunicationTag[]; provenance: Record<string, unknown> } {
  const values = new Map<MoonSleepCommunicationTag, Record<string, unknown>>();
  for (const row of baseline) {
    values.set(row.tag, {
      source: "classifier",
      confidence: row.confidence,
      rationale: row.rationale,
    });
  }
  for (const correction of corrections) {
    if (correction.action === "remove") {
      values.delete(correction.tag);
    } else {
      values.set(correction.tag, {
        source: "operator_correction",
        actor_id: correction.actorId,
        correction_record_id: correction.recordId,
      });
    }
  }
  const tags = [...values.keys()].toSorted();
  return { tags, provenance: Object.fromEntries(tags.map((tag) => [tag, values.get(tag)])) };
}

export function moonSleepCommunicationProjectionIds(
  record: RuntimeRecord,
  sourceRecordId: string,
): Record<string, unknown> {
  const rfcMessageId = normalizeMessageId(
    metadataValue(record, "rfc_message_id") ?? metadataValue(record, "message_id"),
  );
  const references = referenceMessageIds(metadataValue(record, "references"));
  const inReplyTo = normalizeMessageId(metadataValue(record, "in_reply_to"));
  const rootMessageId = references[0] ?? inReplyTo ?? rfcMessageId;
  const gmailThreadId = asString(metadataValue(record, "thread_id"));
  const direction = moonSleepMessageDirection(record);
  const sender = normalizeEmail(asString(record.sender_contact_id));
  const receiver = normalizeEmail(asString(record.receiver_contact_id));
  const mailbox = direction === "outbound" ? sender : receiver;
  const logicalBasis = rfcMessageId
    ? `rfc-message-id:${rfcMessageId}`
    : `source-record:${sourceRecordId}`;
  const conversationBasis = rootMessageId
    ? `rfc-root:${rootMessageId}`
    : gmailThreadId && mailbox
      ? `gmail-thread:${mailbox}:${gmailThreadId}`
      : logicalBasis;
  const participantEmail = moonSleepExternalParticipantEmail(record);
  return {
    logical_message_id: `logical_email_${sha256(logicalBasis)}`,
    logical_message_basis: rfcMessageId ? "rfc_message_id" : "source_record",
    rfc_message_id: rfcMessageId,
    reply_root_message_id: rootMessageId,
    provider_thread_id: gmailThreadId || null,
    conversation_id: `email_conversation_${sha256(conversationBasis)}`,
    conversation_basis: rootMessageId
      ? "rfc_reply_root"
      : gmailThreadId && mailbox
        ? "mailbox_provider_thread"
        : "logical_message",
    communication_stream_id: participantEmail
      ? `email_stream_${sha256(`email:${participantEmail}`)}`
      : `email_stream_unresolved_${sha256(logicalBasis)}`,
    stream_basis: participantEmail ? "exact_email_transport_anchor" : "unresolved_message",
    external_participant_email: participantEmail,
    canonical_customer_identity: false,
  };
}

// Intake and the classifier supply different evidence. Only the first write uses the
// proposed assertion. A retry must observe the saved assertion under the same producer.
export async function saveMoonSleepCommunicationObservation(
  ctx: JobScriptContext,
  sourceRecord: RuntimeRecord,
  identity: DerivedRecordLookupRequest,
  proposed: Record<string, unknown>,
) {
  const existing = await ctx.derivedRecords.lookup(identity);
  const assertion: Record<string, unknown> = existing?.assertion ?? {
    ...proposed,
    authority: {
      customer_identity: false,
      order_selection: false,
      completion: false,
      remedy: false,
      send: false,
    },
  };
  const { record_id: projectionRecordId } =
    existing ?? (await ctx.derivedRecords.commit({ ...identity, assertion }));
  const projection = asObject(assertion.projection);
  const logicalMessageId = asString(projection.logical_message_id);
  const conversationId = asString(projection.conversation_id);
  const communicationStreamId = asString(projection.communication_stream_id);
  if (!logicalMessageId || !conversationId || !communicationStreamId) {
    throw nonRetryable("communication projection is missing stable message identifiers");
  }
  const messageTimestamp = Number(sourceRecord.timestamp);
  const sourceReceivedAt = Number(sourceRecord.received_at);
  const projectionRecord = await readRecord(ctx, projectionRecordId);
  if (asString(projectionRecord.platform) !== "nex-derived") {
    throw nonRetryable("communication projection record is not nex-derived");
  }
  const projectionObservedAt = Number(projectionRecord.received_at);
  if (
    !Number.isSafeInteger(messageTimestamp) ||
    messageTimestamp < 0 ||
    !Number.isSafeInteger(sourceReceivedAt) ||
    sourceReceivedAt < 0 ||
    !Number.isSafeInteger(projectionObservedAt) ||
    projectionObservedAt < 0
  ) {
    throw nonRetryable("communication source record timestamps are invalid");
  }
  const effectiveTags = Array.isArray(assertion.effective_tags)
    ? assertion.effective_tags.map(asString).filter(Boolean)
    : [];
  const materialized = await ctx.invoke<CommunicationObservationResult>(
    "communications.messages.observe",
    {
      projection_record_id: projectionRecordId,
      source_record_id: identity.source_record_id,
      producer_version: identity.producer_version,
      logical_message_id: logicalMessageId,
      conversation_id: conversationId,
      communication_stream_id: communicationStreamId,
      message_timestamp: messageTimestamp,
      source_received_at: sourceReceivedAt,
      projection_observed_at: projectionObservedAt,
      message_direction: asString(assertion.message_direction) || "unknown",
      helpdesk_candidate: assertion.helpdesk_candidate === true,
      issue_summary: asString(assertion.issue_summary) || "General support",
      external_participant_email: asString(projection.external_participant_email) || null,
      effective_tags: effectiveTags,
    },
  );
  return { projectionRecordId, materialized, reused: Boolean(existing), projection };
}

async function executeMoonSleepCommunicationProjector(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const event = asObject(input.event);
  const properties = asObject(event.properties);
  if (
    asString(event.type) !== "record.ingested" ||
    asString(properties.platform) !== "nex-derived"
  ) {
    throw nonRetryable(
      "MoonSleep communication projector requires a nex-derived record.ingested event",
    );
  }
  const classifierRecordId = asString(properties.record_id);
  if (!classifierRecordId) {
    throw nonRetryable("classifier derived record id is required");
  }
  const classifierRecord = await readRecord(ctx, classifierRecordId);
  const classifierPayload = asObject(classifierRecord.payload);
  const derivation = asObject(classifierPayload.derivation);
  if (
    asString(classifierRecord.platform) !== "nex-derived" ||
    asString(derivation.producer_id) !== MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID ||
    asString(derivation.producer_version) !== MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION
  ) {
    throw nonRetryable("derived record is not the current MoonSleep Gmail classifier assertion");
  }
  const sourceRecordId = asString(derivation.source_record_id);
  if (!isMoonSleepGmailMessageSourceRecordId(sourceRecordId)) {
    throw nonRetryable("classifier assertion does not reference a Gmail message record");
  }
  const sourceRecord = await readRecord(ctx, sourceRecordId);
  if (!isMoonSleepGmailMessageRecord(sourceRecordId, sourceRecord)) {
    throw nonRetryable("classification source is not a Gmail message");
  }
  const requestedCorrectionIds = Array.isArray(input.correction_record_ids)
    ? input.correction_record_ids.map(asString).filter(Boolean)
    : [];
  const corrections = await readCorrections(ctx, sourceRecordId, requestedCorrectionIds);
  const classification = asObject(asObject(classifierPayload.assertion).classification);
  const classifierRelevance = asString(classification.helpdesk_relevance) || "review";
  const baselineTags = classifierTags(classification);
  const projectedTags = effectiveTags(baselineTags, corrections);
  const projection = moonSleepCommunicationProjectionIds(sourceRecord, sourceRecordId);
  const projectedExternalParticipantEmail = asString(projection.external_participant_email) || null;
  const isRecognizedWebsiteSupportForm =
    projectedExternalParticipantEmail !== null &&
    contactFormRelay(asString(sourceRecord.sender_contact_id)) !== null;
  const isAutomatedNotification = projectedTags.tags.includes(
    "relationship:automated_notification",
  );
  const gmailDraft = isMoonSleepGmailDraft(sourceRecord);
  const moonSleepAutomaticReply = isMoonSleepAutomaticReplyRecord(sourceRecord);
  const hasWeb3FormsRelayAddress = isWeb3FormsRelayAddress(projectedExternalParticipantEmail);
  const helpdeskCandidate =
    projectedExternalParticipantEmail !== null &&
    (projectedTags.tags.includes("relationship:customer_support") ||
      projectedTags.tags.includes("relationship:prospective_customer")) &&
    classifierRelevance !== "exclude" &&
    !projectedTags.tags.includes("relationship:spam_irrelevant") &&
    !hasWeb3FormsRelayAddress &&
    !gmailDraft &&
    !moonSleepAutomaticReply &&
    (!isAutomatedNotification || isRecognizedWebsiteSupportForm);
  const assertionId = moonSleepCommunicationProjectionAssertionIdentity({
    sourceRecordId,
    classifierRecordId,
    correctionRecordIds: corrections.map((row) => row.recordId),
  });
  const assertion = {
    source_record_id: sourceRecordId,
    classifier_record_id: classifierRecordId,
    classifier_producer_version: MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
    classifier_relevance: classifierRelevance,
    helpdesk_candidate: helpdeskCandidate,
    helpdesk_admission: {
      recognized_website_support_form: isRecognizedWebsiteSupportForm,
      automated_notification: isAutomatedNotification,
      gmail_draft: gmailDraft,
      moonsleep_automatic_reply: moonSleepAutomaticReply,
      web3forms_relay_address: hasWeb3FormsRelayAddress,
      classifier_relevance: classifierRelevance,
      policy_version: MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
    },
    issue_summary: asString(classification.issue_summary),
    message_direction: moonSleepMessageDirection(sourceRecord),
    baseline_tags: baselineTags,
    correction_record_ids: corrections.map((row) => row.recordId),
    effective_tags: projectedTags.tags,
    effective_tag_provenance: projectedTags.provenance,
    projection,
  };
  const { projectionRecordId, materialized, reused } = await saveMoonSleepCommunicationObservation(
    ctx,
    sourceRecord,
    {
      source_record_id: sourceRecordId,
      producer_id: MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_ID,
      producer_version: MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
      assertion_id: assertionId,
    },
    assertion,
  );
  if (reused) {
    return {
      ok: true,
      source_record_id: sourceRecordId,
      projection_record_id: projectionRecordId,
      reused_existing: true,
      materialization_observation_id: asString(materialized.observation_id),
      materialization_replayed: materialized.replayed === true,
    };
  }
  return {
    ok: true,
    source_record_id: sourceRecordId,
    projection_record_id: projectionRecordId,
    reused_existing: false,
    logical_message_id: asString(assertion.projection.logical_message_id),
    conversation_id: asString(assertion.projection.conversation_id),
    communication_stream_id: asString(assertion.projection.communication_stream_id),
    helpdesk_candidate: helpdeskCandidate,
    effective_tags: projectedTags.tags,
    materialization_observation_id: asString(materialized.observation_id),
    materialization_created: materialized.created === true,
    materialization_became_current: materialized.became_current === true,
  };
}

export default mailHandler(
  MOONSLEEP_COMMUNICATION_PROJECTOR_JOB_NAME,
  executeMoonSleepCommunicationProjector,
);
