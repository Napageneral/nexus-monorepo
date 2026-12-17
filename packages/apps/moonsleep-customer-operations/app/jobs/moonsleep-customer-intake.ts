import type { JobScriptContext } from "./runtime.js";
import {
  contactFormRelay,
  isAutomatedSenderEmail,
  isWeb3FormsRelayAddress,
} from "./contact-identifiers.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import {
  isMoonSleepGmailDraft,
  saveMoonSleepCommunicationObservation,
  moonSleepCommunicationProjectionIds,
  moonSleepHandoffMailbox,
  moonSleepMessageDirection,
  type MoonSleepCommunicationRuntimeRecord,
} from "./moonsleep-communication-projector.js";
import {
  MOONSLEEP_CUSTOMER_INTAKE_POLICY_VERSION,
  MOONSLEEP_CUSTOMER_INTAKE_PRODUCER_ID,
  MOONSLEEP_CUSTOMER_SITUATION_HISTORY_LIMIT,
} from "./moonsleep-customer-intake-contract.js";
import {
  INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_ID,
  MOONSLEEP_CUSTOMER_INVESTIGATION_MAX_ATTEMPTS,
  MOONSLEEP_CUSTOMER_INVESTIGATION_PROMPT_VERSION,
} from "./moonsleep-customer-investigation-contract.js";
import { asObject, asString, asArray } from "./operations-values.js";

/** How many completed investigation runs the builder scans to find this customer's previous run. */
const PREVIOUS_RUN_SCAN_LIMIT = 50;
import {
  buildMoonSleepCustomerInvestigationInput,
  type MoonSleepCustomerSituationInput,
} from "./moonsleep-customer-investigation.js";
import {
  counterpartyClassForEmail,
  isMoonSleepCounterpartyClass,
  isMoonSleepInternalEmail,
  moonSleepCounterpartyDomains,
  moonSleepLoopActorEntityId,
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
  type MoonSleepCounterpartyClass,
} from "./moonsleep-customer-loops-contract.js";
import { readMoonSleepLoopState } from "./moonsleep-customer-loops.js";
import {
  isMoonSleepAutomaticReplyRecord,
  isMoonSleepGmailMessageRecord,
} from "./moonsleep-gmail-classifier.js";
import { recordIntakeLoop } from "./operations-loops.js";

/** Shopify order summaries carried into the Situation (bounded; the agent reads detail per order). */
const SITUATION_ORDER_LIMIT = 5;
const SITUATION_ORDER_FIELDS = [
  "order_reference",
  "order_id",
  "created_at",
  "financial_status",
  "fulfillment_status",
  "cancelled_at",
  "total",
  "line_items",
] as const;

type RuntimeEvent = {
  id?: unknown;
  type?: unknown;
  properties?: unknown;
  created_at?: unknown;
};

type CommunicationStreamMessage = {
  logical_message_id?: unknown;
  conversation_id?: unknown;
  source_record_id?: unknown;
  projection_record_id?: unknown;
  message_timestamp?: unknown;
  source_received_at?: unknown;
  message_direction?: unknown;
  helpdesk_candidate?: unknown;
  issue_summary?: unknown;
  external_participant_email?: unknown;
  effective_tags?: unknown;
};

function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

function emailAddress(value: unknown): string | null {
  const text = asString(value).toLowerCase();
  const match = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/u);
  return match?.[0] ?? null;
}

function metadataValue(record: MoonSleepCommunicationRuntimeRecord, field: string): unknown {
  const metadata = asObject(record.metadata);
  const payload = asObject(record.payload);
  return metadata[field] ?? asObject(metadata.headers)[field] ?? payload[field];
}

const AUTOMATIC_REPLY_SUBJECT_PREFIXES = [
  "automatic reply",
  "auto-reply",
  "auto reply",
  "autoreply",
  "automated response",
  "auto-response",
  "auto response",
  "out of office",
  "out-of-office",
];
const AUTOMATIC_REPLY_HEADER_NAMES = ["x-autoreply", "x-autorespond", "x-auto-response-suppress"];
const AUTOMATIC_PRECEDENCE_VALUES = new Set(["auto_reply", "auto-reply", "bulk", "junk"]);

function lowerHeaderMap(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const header = asObject(entry);
      const name = asString(header.name).toLowerCase();
      if (name && !map.has(name)) {
        map.set(name, asString(header.value));
      }
    }
    return map;
  }
  for (const [name, raw] of Object.entries(asObject(value))) {
    const key = name.toLowerCase();
    if (!map.has(key)) {
      map.set(key, Array.isArray(raw) ? raw.map(asString).join(", ") : asString(raw));
    }
  }
  return map;
}

/** The provider's own header list (Gmail: payload.headers[{name, value}]), when the Record carries it. */
function providerHeaderMap(record: MoonSleepCommunicationRuntimeRecord): Map<string, string> {
  const providerPayload = asObject(
    asObject(asObject(record.payload).source_metadata).provider_payload,
  );
  let providerObject: Record<string, unknown> = asObject(providerPayload.payload)
    ? providerPayload
    : {};
  const providerObjectJson = asString(providerPayload.provider_object_json);
  if (providerObjectJson) {
    try {
      providerObject = asObject(JSON.parse(providerObjectJson));
    } catch {
      providerObject = {};
    }
  }
  return lowerHeaderMap(asObject(providerObject.payload).headers);
}

/**
 * A customer's mail client answering by itself (out of office, "automatic reply", vacation
 * responders). MoonSleep's own auto-replies are caught separately; this covers inbound ones, which
 * carry an Auto-Submitted or vendor header, an automated precedence, or a tell-tale subject.
 */
/** The message's Auto-Submitted header, lowercased ("auto-replied", "auto-generated", "no"), or "". */
export function moonSleepAutoSubmittedValue(record: MoonSleepCommunicationRuntimeRecord): string {
  const headers = new Map<string, string>([
    ...providerHeaderMap(record),
    ...lowerHeaderMap(asObject(record.metadata).headers),
  ]);
  return headers.get("auto-submitted")?.trim().toLowerCase() ?? "";
}

export function isMoonSleepInboundAutomaticReplyRecord(
  record: MoonSleepCommunicationRuntimeRecord,
): boolean {
  const subject = asString(metadataValue(record, "subject")).toLowerCase();
  if (AUTOMATIC_REPLY_SUBJECT_PREFIXES.some((prefix) => subject.startsWith(prefix))) {
    return true;
  }
  const headers = new Map<string, string>([
    ...providerHeaderMap(record),
    ...lowerHeaderMap(asObject(record.metadata).headers),
  ]);
  const autoSubmitted = headers.get("auto-submitted")?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") {
    return true;
  }
  if (AUTOMATIC_REPLY_HEADER_NAMES.some((name) => headers.has(name))) {
    return true;
  }
  const precedence = headers.get("precedence")?.trim().toLowerCase();
  return Boolean(precedence && AUTOMATIC_PRECEDENCE_VALUES.has(precedence));
}

function isIdempotencyPayloadMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("idempotency_key_payload_mismatch");
}

/** The Situation run an earlier intake already queued for this Logical Message, if any. */
async function findExistingSituationRun(
  ctx: JobScriptContext,
  situationJobId: string,
  logicalMessageId: string,
): Promise<string | null> {
  const listed = await ctx.invoke<{
    runs?: Array<{ id?: unknown; input_json?: unknown }>;
  }>("jobs.runs.list", {
    job_definition_id: situationJobId,
    limit: PREVIOUS_RUN_SCAN_LIMIT,
  });
  for (const run of asArray(listed.runs).map((row) => asObject(row))) {
    if (asString(run.input_json).includes(logicalMessageId) && asString(run.id)) {
      return asString(run.id);
    }
  }
  return null;
}

async function readRecord(
  ctx: JobScriptContext,
  id: string,
): Promise<MoonSleepCommunicationRuntimeRecord> {
  const result = await ctx.invoke<{
    record?: MoonSleepCommunicationRuntimeRecord;
  }>("records.get", {
    id,
  });
  if (!result.record || asString(result.record.id) !== id) {
    throw nonRetryable(`record is unavailable: ${id}`);
  }
  return result.record;
}

function eventFromInput(input: Record<string, unknown>): RuntimeEvent[] {
  if (Array.isArray(input.events)) {
    return input.events.map((event) => asObject(event));
  }
  if (input.event) {
    return [asObject(input.event)];
  }
  throw nonRetryable("customer intake requires event or events");
}

function sourceRecordIdFromEvent(event: RuntimeEvent): string {
  const properties = asObject(event.properties);
  if (asString(event.type) !== "record.ingested" || asString(properties.platform) !== "gmail") {
    throw nonRetryable("customer intake accepts only live Gmail record.ingested events");
  }
  const recordId = asString(properties.record_id);
  if (!recordId) {
    throw nonRetryable("customer intake event requires record_id");
  }
  return recordId;
}

async function fanOutEvents(
  ctx: JobScriptContext,
  events: RuntimeEvent[],
): Promise<Record<string, unknown>> {
  const runs = await Promise.all(
    events.map(async (event) => {
      const recordId = sourceRecordIdFromEvent(event);
      try {
        const invoked = await ctx.invoke<{
          run?: { id?: unknown };
          replayed?: unknown;
        }>("jobs.invoke", {
          job_id: ctx.job.id,
          trigger_source: "moonsleep_customer_intake_batch",
          input: { event },
          max_attempts: 4,
          idempotency_key: `moonsleep:customer-intake:${MOONSLEEP_CUSTOMER_INTAKE_POLICY_VERSION}:${recordId}`,
        });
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

/** The canonical Entity behind an external address, minted through the identity observation path. */
async function observeCounterpartyEntity(
  ctx: JobScriptContext,
  email: string,
  sourceRecordId: string,
  observedAt: number,
): Promise<string> {
  const identity = await ctx.invoke<{ canonical_entity_id?: unknown }>("contacts.observe", {
    platform: "email",
    space_id: "",
    contact_id: email,
    source_observation_id: sourceRecordId,
    observed_at: observedAt,
    entity_name: email,
    entity_type: "person",
  });
  return asString(identity.canonical_entity_id);
}

async function processIntakeEvent(
  ctx: JobScriptContext,
  event: RuntimeEvent,
): Promise<Record<string, unknown>> {
  const sourceRecordId = sourceRecordIdFromEvent(event);
  const sourceRecord = await readRecord(ctx, sourceRecordId);
  if (!isMoonSleepGmailMessageRecord(sourceRecordId, sourceRecord)) {
    return {
      ok: true,
      source_record_id: sourceRecordId,
      admitted: false,
      skip_reason: "not_gmail_message",
    };
  }

  const direction = moonSleepMessageDirection(sourceRecord);
  const proposed = moonSleepCommunicationProjectionIds(sourceRecord, sourceRecordId);
  const identity = {
    producer_id: MOONSLEEP_CUSTOMER_INTAKE_PRODUCER_ID,
    producer_version: MOONSLEEP_CUSTOMER_INTAKE_POLICY_VERSION,
    source_record_id: sourceRecordId,
  };
  const assertion = {
    source_record_id: sourceRecordId,
    helpdesk_candidate: false,
    helpdesk_admission: {
      status: "pending_investigation",
      policy_version: MOONSLEEP_CUSTOMER_INTAKE_POLICY_VERSION,
    },
    issue_summary: "Pending customer investigation",
    message_direction: direction,
    effective_tags: ["relationship:customer_support"],
    projection: proposed,
  };
  const { projectionRecordId, materialized, projection } =
    await saveMoonSleepCommunicationObservation(
      ctx,
      sourceRecord,
      { ...identity, assertion_id: canonicalJsonSha256(identity) },
      assertion,
    );

  const logicalMessageId = asString(projection.logical_message_id);
  const communicationStreamId = asString(projection.communication_stream_id);
  const externalParticipantEmail = asString(projection.external_participant_email).toLowerCase();
  const relaySenderEmail = emailAddress(sourceRecord.sender_contact_id);
  // A retry observes the saved projection. Do not admit a form if today's evidence
  // disagrees with its saved anchor. The retired Web3Forms relay remains automated.
  const senderEmail =
    contactFormRelay(relaySenderEmail) === "moonsleep"
      ? asString(proposed.external_participant_email) || null
      : relaySenderEmail;
  const identityResolvable =
    direction === "inbound" && Boolean(senderEmail) && senderEmail === externalParticipantEmail;
  const agentEntityId = moonSleepLoopActorEntityId(asObject(ctx.job.config));
  const counterpartyDomains = moonSleepCounterpartyDomains(asObject(ctx.job.config));
  if (!counterpartyDomains) {
    ctx.log.warn(
      "customer intake job config has no valid counterparty_domains; partner and supplier mail is sorted as customer until register --counterparty-domains-file runs",
    );
  } else if (counterpartyDomains.partner.size === 0 || counterpartyDomains.supplier.size === 0) {
    const emptyClasses = [
      ...(counterpartyDomains.partner.size === 0 ? ["partner"] : []),
      ...(counterpartyDomains.supplier.size === 0 ? ["supplier"] : []),
    ];
    const empty = emptyClasses.join(" and ");
    const listWord = emptyClasses.length > 1 ? "lists" : "list";
    ctx.log.warn(
      `customer intake job config counterparty_domains has empty ${empty} ${listWord}; ${empty} mail is sorted as customer until register --counterparty-domains-file runs`,
    );
  }
  const subject = asString(metadataValue(sourceRecord, "subject"));
  const threadId =
    asString(sourceRecord.thread_id) || asString(metadataValue(sourceRecord, "thread_id")) || null;
  const occurredAt = Number(sourceRecord.timestamp) || Date.now();
  const mailbox =
    direction === "outbound"
      ? emailAddress(sourceRecord.sender_contact_id)
      : emailAddress(sourceRecord.receiver_contact_id);
  // The evidence a loop event stands on: the Record's exact payload digest and the message facts.
  const payloadSha256 = asString(metadataValue(sourceRecord, "immutable_record_payload_sha256"));
  const platform = asString(sourceRecord.platform) || "gmail";
  let loop: Record<string, unknown> = {
    loop_id: null,
    skipped: "not_a_loop_event",
  };
  // Casey's send that copies tyler@ hands the conversation to Tyler: not an answer (CS-P47).
  const handoffTo = direction === "outbound" ? moonSleepHandoffMailbox(sourceRecord) : null;
  if (
    direction === "outbound" &&
    externalParticipantEmail &&
    agentEntityId &&
    !contactFormRelay(externalParticipantEmail) &&
    !isWeb3FormsRelayAddress(externalParticipantEmail)
  ) {
    // Our own send flips the ball to them and starts the reply clock (CS-P29); no investigation.
    // A hand-off does neither (see handoffTo in mergeLoopEvent).
    const counterpartyEntityId = await observeCounterpartyEntity(
      ctx,
      externalParticipantEmail,
      sourceRecordId,
      occurredAt,
    );
    loop = counterpartyEntityId
      ? await recordIntakeLoop(ctx, MOONSLEEP_CUSTOMER_LOOP_PROFILE, {
          participantEmail: externalParticipantEmail,
          subject,
          direction: "outbound",
          counterpartyEntityId,
          agentEntityId,
          recordId: sourceRecordId,
          payloadSha256,
          platform,
          mailbox,
          threadId,
          occurredAt,
          counterpartyClass: counterpartyClassForEmail(
            externalParticipantEmail,
            counterpartyDomains,
          ),
          handoffTo,
        })
      : { loop_id: null, error: "counterparty entity unavailable" };
  } else if (!agentEntityId) {
    loop = {
      loop_id: null,
      skipped: "loop_actor_entity_id missing from intake job config",
    };
  }
  const skipReason =
    direction === "outbound"
      ? "outbound_history_only"
      : direction !== "inbound"
        ? "direction_unresolved"
        : isMoonSleepGmailDraft(sourceRecord)
          ? "gmail_draft"
          : isMoonSleepAutomaticReplyRecord(sourceRecord) ||
              isMoonSleepInboundAutomaticReplyRecord(sourceRecord)
            ? "automatic_reply"
            : isAutomatedSenderEmail(senderEmail)
              ? "automated_sender"
              : !identityResolvable
                ? // One of our own addresses reaching another of our mailboxes is internal
                  // mail, not a pending identity; the residual (an external sender the
                  // projection could not resolve) keeps the old name and should stay near zero.
                  isMoonSleepInternalEmail(senderEmail)
                  ? "internal_mail"
                  : "identity_pending"
                : null;
  if (skipReason) {
    return {
      ok: true,
      source_record_id: sourceRecordId,
      projection_record_id: projectionRecordId,
      logical_message_id: logicalMessageId,
      communication_stream_id: communicationStreamId,
      materialization_replayed: materialized.replayed === true,
      admitted: false,
      skip_reason: skipReason,
      ...(handoffTo ? { handoff_to: handoffTo } : {}),
      loop,
    };
  }

  const customerEntityId = await observeCounterpartyEntity(
    ctx,
    senderEmail ?? "",
    sourceRecordId,
    Number(sourceRecord.timestamp),
  );
  if (!customerEntityId) {
    throw nonRetryable("customer intake contact observation returned no canonical Entity");
  }
  const counterpartyClass: MoonSleepCounterpartyClass = counterpartyClassForEmail(
    senderEmail,
    counterpartyDomains,
  );
  if (agentEntityId) {
    loop = await recordIntakeLoop(ctx, MOONSLEEP_CUSTOMER_LOOP_PROFILE, {
      participantEmail: externalParticipantEmail,
      subject,
      direction: "inbound",
      counterpartyEntityId: customerEntityId,
      agentEntityId,
      recordId: sourceRecordId,
      payloadSha256,
      platform,
      mailbox,
      threadId,
      occurredAt,
      counterpartyClass,
    });
  }

  const situationJobId = asString(asObject(ctx.job.config).situation_job_id);
  if (!situationJobId) {
    throw nonRetryable("customer intake requires situation_job_id in job configuration");
  }
  let invoked: { run?: { id?: unknown }; replayed?: unknown };
  try {
    invoked = await ctx.invoke<{ run?: { id?: unknown }; replayed?: unknown }>("jobs.invoke", {
      job_id: situationJobId,
      trigger_source: "moonsleep_logical_message_admitted",
      input: {
        logical_message_id: logicalMessageId,
        communication_stream_id: communicationStreamId,
        customer_entity_id: customerEntityId,
        counterparty_class: counterpartyClass,
        loop_id: asString(loop.loop_id) || null,
        // What the investigation's turn Observation replays: the same message evidence.
        loop_evidence: {
          record_id: sourceRecordId,
          payload_sha256: payloadSha256,
          platform,
          direction: "inbound",
          mailbox,
          thread_id: threadId,
          counterparty_email: externalParticipantEmail,
          counterparty_class: counterpartyClass,
          subject: (subject || "(no subject)").slice(0, 200),
          occurred_at: occurredAt,
        },
      },
      max_attempts: 4,
      idempotency_key: `moonsleep:customer-situation:${MOONSLEEP_CUSTOMER_INTAKE_POLICY_VERSION}:${logicalMessageId}`,
    });
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    // A replayed event reaches this point from a new intake run; the Logical Message was already
    // admitted once and the idempotency key holds that admission. A durable no-op, never a second
    // Situation and never a quarantined run.
    return {
      ok: true,
      source_record_id: sourceRecordId,
      projection_record_id: projectionRecordId,
      logical_message_id: logicalMessageId,
      communication_stream_id: communicationStreamId,
      customer_entity_id: customerEntityId,
      materialization_replayed: materialized.replayed === true,
      admitted: false,
      skip_reason: "already_admitted",
      loop,
      existing_situation_run_id: await findExistingSituationRun(
        ctx,
        situationJobId,
        logicalMessageId,
      ),
    };
  }
  return {
    ok: true,
    source_record_id: sourceRecordId,
    projection_record_id: projectionRecordId,
    logical_message_id: logicalMessageId,
    communication_stream_id: communicationStreamId,
    counterparty_class: counterpartyClass,
    loop,
    admitted: true,
    situation_job_run_id: asString(invoked.run?.id) || null,
    situation_job_replayed: invoked.replayed === true,
  };
}

export async function executeMoonSleepCustomerIntake(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const events = eventFromInput(asObject(ctx.input));
  if (events.length > 1) {
    return fanOutEvents(ctx, events);
  }
  return processIntakeEvent(ctx, events[0]);
}

function unavailable(reason: string): Record<string, unknown>[] {
  return [{ status: "unavailable", reason }];
}

function pickFields(
  value: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    fields
      .filter((field) => value[field] !== undefined && value[field] !== null)
      .map((field) => [field, value[field]]),
  );
}

/** The customer's Shopify orders, bounded, so the turn starts with the order facts in hand. */
async function readRelatedOrders(
  ctx: JobScriptContext,
  customerEntityId: string,
): Promise<Record<string, unknown>[]> {
  try {
    const slice = asObject(
      await ctx.invoke("moonsleep.customer_operations.inspect", {
        focus: "orders",
        customer_entity_id: customerEntityId,
        limit: SITUATION_ORDER_LIMIT,
      }),
    );
    if (asString(slice.status) !== "ok") {
      return unavailable(asString(slice.reason) || "orders slice unavailable");
    }
    return asArray(slice.orders)
      .slice(0, SITUATION_ORDER_LIMIT)
      .map((order) => pickFields(asObject(order), SITUATION_ORDER_FIELDS));
  } catch (error) {
    return unavailable(
      `orders slice failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The loop this message landed on, from its state facet. */
async function readAffectedLoops(
  ctx: JobScriptContext,
  loopId: string,
): Promise<Record<string, unknown>[]> {
  try {
    const state = await readMoonSleepLoopState(ctx.invoke, loopId);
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
        order_refs: state.order_refs,
        hold_refs: state.hold_refs,
        last_triage: state.last_triage,
        waiting_since: state.waiting_since,
        // Whose mailboxes the conversation is in: tyler@ once Casey hands it to him (CS-P47).
        mailboxes: state.mailboxes,
      },
    ];
  } catch (error) {
    return unavailable(
      `loop state failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function findPreviousInvestigationRun(
  ctx: JobScriptContext,
  investigationJobId: string,
  customerEntityId: string,
): Promise<string | null> {
  const listed = await ctx.invoke<{
    runs?: Array<{ id?: unknown; input_json?: unknown }>;
  }>("jobs.runs.list", {
    job_definition_id: investigationJobId,
    status: "completed",
    limit: PREVIOUS_RUN_SCAN_LIMIT,
  });
  for (const run of asArray(listed.runs).map((row) => asObject(row))) {
    let input: Record<string, unknown> = {};
    try {
      input = asObject(JSON.parse(asString(run.input_json) || "{}"));
    } catch {
      continue;
    }
    if (asString(input.customer_entity_id) === customerEntityId && asString(run.id)) {
      return asString(run.id);
    }
  }
  return null;
}

/** Outbound messages of a conversation read for a hand-off, newest first. */
const HANDOFF_SCAN_LIMIT = 10;

/**
 * tyler@ when Casey handed this conversation to Tyler: one of our sends in it is hers and copies tyler@
 * (CS-P47 as amended 2026-09-23). Read from the thread's own records, so a hand-off from before the
 * loop recorded them (2026-09-23 afternoon, seventeen open cases) counts too. A record that cannot be
 * read is skipped: the answer is then only as good as the loop's mailboxes.
 */
async function caseyHandoffInThread(
  ctx: JobScriptContext,
  messages: readonly Record<string, unknown>[],
): Promise<string | null> {
  const outbound = messages
    .filter((message) => message.message_direction === "outbound")
    .map((message) => asString(message.source_record_id))
    .filter(Boolean)
    .slice(0, HANDOFF_SCAN_LIMIT);
  for (const id of outbound) {
    try {
      const handedTo = moonSleepHandoffMailbox(await readRecord(ctx, id));
      if (handedTo) {
        return handedTo;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function executeMoonSleepCustomerSituation(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const logicalMessageId = asString(input.logical_message_id);
  const communicationStreamId = asString(input.communication_stream_id);
  const customerEntityId = asString(input.customer_entity_id);
  if (!logicalMessageId || !communicationStreamId || !customerEntityId) {
    throw nonRetryable(
      "customer Situation builder requires logical_message_id, communication_stream_id, and customer_entity_id",
    );
  }
  const stream = await ctx.invoke<{ messages?: CommunicationStreamMessage[] }>(
    "communications.streams.get",
    {
      communication_stream_id: communicationStreamId,
      // Newest first: the triggering message is the newest inbound one, so it is always inside
      // the window (oldest-first dropped it on long threads: 63 quarantines by 2026-09-17).
      limit: MOONSLEEP_CUSTOMER_SITUATION_HISTORY_LIMIT,
      newest_first: true,
    },
  );
  const messages = asArray(stream.messages).map((message) => asObject(message));
  const triggeringMessage = messages.find(
    (message) => asString(message.logical_message_id) === logicalMessageId,
  );
  if (!triggeringMessage || triggeringMessage.message_direction !== "inbound") {
    throw nonRetryable("customer Situation trigger is not a current inbound Logical Message");
  }
  const sourceRecordId = asString(triggeringMessage.source_record_id);
  const sourceRecord = await readRecord(ctx, sourceRecordId);
  const participantEmail = asString(triggeringMessage.external_participant_email).toLowerCase();
  if (!participantEmail || emailAddress(sourceRecord.sender_contact_id) !== participantEmail) {
    return {
      ok: true,
      admitted: false,
      skip_reason: "identity_pending",
      logical_message_id: logicalMessageId,
    };
  }
  const entityResult = await ctx.invoke<{ entity?: Record<string, unknown> }>("entities.get", {
    id: customerEntityId,
  });
  const entity = asObject(entityResult.entity);
  const canonicalEntityId = asString(entity.id);
  if (!canonicalEntityId) {
    throw nonRetryable(`customer Entity is unavailable: ${customerEntityId}`);
  }

  const connectionId = asString(sourceRecord.connection_id);
  const threadId =
    asString(sourceRecord.thread_id) || asString(metadataValue(sourceRecord, "thread_id"));
  const handedTo = await caseyHandoffInThread(ctx, messages);
  // References only: the agent reads message bodies through the bounded inspect capability.
  const threadSourceRecordIds = Array.from(
    new Set([
      sourceRecordId,
      ...messages.map((message) => asString(message.source_record_id)).filter(Boolean),
    ]),
  ).toSorted();
  const investigationJobId =
    asString(asObject(ctx.job.config).investigation_job_id) ||
    INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_ID;
  const previousAgentRunId = await findPreviousInvestigationRun(
    ctx,
    investigationJobId,
    canonicalEntityId,
  );
  // The operating brief is the main agent's shared notes; the Situation records which revision the
  // turn was built against so a stale proposal is visible later.
  const briefSlice = asObject(
    await ctx.invoke("moonsleep.customer_operations.inspect", {
      focus: "brief",
      customer_entity_id: canonicalEntityId,
    }),
  );
  const operatingBrief =
    asString(briefSlice.status) === "ok" && asString(briefSlice.revision)
      ? {
          status: "ok" as const,
          revision: asString(briefSlice.revision),
          record_id: asString(briefSlice.record_id) || null,
        }
      : {
          status: "unavailable" as const,
          reason: "No operating brief has been published on this runtime.",
        };
  const loopId = asString(input.loop_id) || null;
  // The Situation job's config carries no counterparty_domains: this fallback runs only when the
  // invoker passed no valid counterparty_class (the intake and the watch always pass one).
  const counterpartyClass: MoonSleepCounterpartyClass = isMoonSleepCounterpartyClass(
    input.counterparty_class,
  )
    ? input.counterparty_class
    : counterpartyClassForEmail(participantEmail);
  const loopEvidence = asObject(input.loop_evidence);
  const situation: MoonSleepCustomerSituationInput = {
    customer: { ...entity, entity_id: canonicalEntityId },
    counterparty_class: counterpartyClass,
    loop_id: loopId,
    loop_evidence: Object.keys(loopEvidence).length > 0 ? loopEvidence : null,
    logical_message_id: logicalMessageId,
    triggering_record_id: sourceRecordId,
    source_record_ids: [sourceRecordId],
    communication_stream_id: communicationStreamId,
    channel: {
      platform: "gmail",
      connection_id: connectionId || null,
      thread_id: threadId || null,
      ...(handedTo ? { handed_to: handedTo } : {}),
    },
    thread_source_record_ids: threadSourceRecordIds,
    previous_agent_run_id: previousAgentRunId,
    operating_brief: operatingBrief,
    related_orders: await readRelatedOrders(ctx, canonicalEntityId),
    affected_loops: loopId
      ? await readAffectedLoops(ctx, loopId)
      : unavailable("No loop was recorded for this admission."),
    affected_commitments: unavailable(
      "Commitments are read through the loop; none are projected into the Situation yet.",
    ),
    evidence_cutoff: ctx.now.toISOString(),
  };
  const investigationInput = buildMoonSleepCustomerInvestigationInput(situation);
  // Keyed by the sealed Situation, the message and THIS Situation run: an identical replay of this
  // run deduplicates, and a Situation run for a message that was investigated before (a rebuild on
  // new evidence, an operator re-run) admits its own investigation. Before the run id was part of
  // the key a re-run carried the earlier run's key with a later evidence cutoff and every attempt
  // was refused as a payload mismatch until the Situation was quarantined (2026-09-18, 3 re-runs).
  const digestPrefix = investigationInput.situation_digest.slice(0, 16);
  const investigationKey = `moonsleep:customer-investigation:${MOONSLEEP_CUSTOMER_INVESTIGATION_PROMPT_VERSION}:${logicalMessageId}:${digestPrefix}:${ctx.run.id}`;
  const investigationInvoke = {
    job_id: investigationJobId,
    trigger_source: "moonsleep_customer_situation_ready",
    input: investigationInput,
    max_attempts: MOONSLEEP_CUSTOMER_INVESTIGATION_MAX_ATTEMPTS,
    idempotency_key: investigationKey,
  };
  type InvestigationInvoked = { run?: { id?: unknown }; replayed?: unknown };
  // Investigations run side by side: each dispatches its own investigator child (nex #856) and
  // waits on it in the job, and only the manager's short deciding turn queues on the one operating
  // session. The one-at-a-time serialization of 2026-09-18 (#842) guarded worker slots while every
  // investigation sat on the single-file main turn; the workflow lane's budget (six, below worker
  // b's eight slots) is the guard now.
  let invoked: InvestigationInvoked;
  try {
    invoked = await ctx.invoke<InvestigationInvoked>("jobs.invoke", investigationInvoke);
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    // The key is taken with another payload: an earlier attempt of this run whose evidence cutoff
    // was read minutes ago. Admit this attempt's investigation under its own attempt-scoped key
    // rather than failing the Situation: a second investigation of the same Situation costs one
    // turn, a quarantined Situation costs the customer an answer.
    const attemptKey = `${investigationKey}:${ctx.execution.authority.attempt_id}`;
    ctx.log.warn(
      `customer situation ${ctx.run.id}: investigation key already admitted with another payload; admitting this attempt's under ${attemptKey}`,
    );
    invoked = await ctx.invoke<InvestigationInvoked>("jobs.invoke", {
      ...investigationInvoke,
      idempotency_key: attemptKey,
    });
  }
  return {
    ok: true,
    admitted: true,
    logical_message_id: logicalMessageId,
    customer_entity_id: canonicalEntityId,
    counterparty_class: counterpartyClass,
    loop_id: loopId,
    triggering_record_id: sourceRecordId,
    source_record_ids: [sourceRecordId],
    thread_source_record_ids: threadSourceRecordIds,
    previous_agent_run_id: previousAgentRunId,
    situation_digest: investigationInput.situation_digest,
    investigation_job_run_id: asString(invoked.run?.id) || null,
    investigation_job_replayed: invoked.replayed === true,
  };
}
