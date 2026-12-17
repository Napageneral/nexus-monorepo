import type { JobScriptContext } from "./runtime.js";
import {
  MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  type MoonSleepInputEvent,
} from "./moonsleep-customer-inputs-contract.js";
import {
  readMoonSleepInputCursor,
  writeMoonSleepInputCursor,
  ensureMoonSleepInputCursorFacetDefinition,
} from "./moonsleep-customer-input-cursor.js";
import { moonSleepLoopActorEntityId } from "./moonsleep-customer-loops-contract.js";
import {
  ensureMoonSleepLoopBasis,
  MOONSLEEP_LOOP_RUNTIME_METHODS,
  recordMoonSleepLoopEvent,
} from "./moonsleep-customer-loops.js";

/**
 * The conditional Shopify feed (Tyler, 2026-09-15: cancellations and paid checkout links or
 * invoices only). Order Records are live in the immutable store (about seven thousand a day), so a
 * cursor over the Record scan is the cheap shape: every ten minutes, read the new shopify.order
 * Records, keep the two conditions, and open or update the order's loop on that Record as evidence.
 * No business effect; no turn is queued yet.
 */
export const MOONSLEEP_CUSTOMER_SHOPIFY_POLL_RUNTIME_METHOD_ALLOWLIST: readonly string[] =
  [
    "contacts.observe",
    "records.scan",
    ...MOONSLEEP_LOOP_RUNTIME_METHODS,
  ].toSorted();

export const MOONSLEEP_SHOPIFY_POLL_INPUT = "shopify";
const DEFAULT_PAGES_PER_RUN = 20;
const PAGE_SIZE = 100;
const SEEN_KEYS_LIMIT = 20_000;
const MAX_PENDING_ATTEMPTS = 20;
/** Stop paging well inside the 240 s job timeout; the cursor resumes next run. */
const DEFAULT_SOFT_DEADLINE_MS = 150_000;
const MAX_EVENTS_ON_OUTPUT = 200;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map((entry) => asObject(entry)) : [];
}
function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type MoonSleepShopifyOrderEvent = {
  /** Named `event`, never `kind` (the MoonSleep policy store forbids a data field named kind). */
  event: "cancellation" | "invoice_paid";
  order_reference: string;
  order_id: string;
  customer_email: string | null;
  record_id: string;
  payload_sha256: string;
  /** When the Record was emitted. */
  occurred_at: number;
  /** When the event itself happened (a cancellation's cancelled_at; else the Record's time). */
  event_at: number;
  key: string;
};

type MoonSleepPendingShopifyEvent = {
  event: MoonSleepShopifyOrderEvent;
  attempts: number;
  last_error: string;
  first_failed_at: number;
};

function shopifyEventFromSummary(
  entry: Record<string, unknown>,
): MoonSleepShopifyOrderEvent {
  const event = asObject(entry.event);
  return {
    event:
      asString(event.event) === "invoice_paid"
        ? "invoice_paid"
        : "cancellation",
    order_reference: asString(event.order_reference),
    order_id: asString(event.order_id),
    customer_email: asString(event.customer_email) || null,
    record_id: asString(event.record_id),
    payload_sha256: asString(event.payload_sha256),
    occurred_at: asNumber(event.occurred_at) ?? 0,
    event_at: asNumber(event.event_at) ?? asNumber(event.occurred_at) ?? 0,
    key: asString(event.key),
  };
}
function pendingToSummary(
  entry: MoonSleepPendingShopifyEvent,
): Record<string, unknown> {
  return {
    event: entry.event,
    attempts: entry.attempts,
    last_error: entry.last_error,
    first_failed_at: entry.first_failed_at,
  };
}

/** The Shopify row of a scanned order Record (the runtime view folds payload_metadata into metadata). */
export function shopifyOrderRow(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const metadata = asObject(record.metadata);
  const direct = asObject(metadata.row);
  if (Object.keys(direct).length > 0) {
    return direct;
  }
  return asObject(
    asObject(
      asObject(asObject(record.payload).source_metadata).payload_metadata,
    ).row,
  );
}

/** The two conditions, as events keyed once per order. */
export function shopifyOrderEvents(
  record: Record<string, unknown>,
): MoonSleepShopifyOrderEvent[] {
  const row = shopifyOrderRow(record);
  const orderId =
    asString(row.order_id) ||
    asString(record.provider_record_id).replace(/^order:/u, "");
  const reference =
    asString(row.name) ||
    (asString(row.order_number) ? `#${asString(row.order_number)}` : orderId);
  if (!orderId) {
    return [];
  }
  const metadata = asObject(record.metadata);
  const base = {
    order_reference: reference,
    order_id: orderId,
    customer_email: asString(row.customer_email).toLowerCase() || null,
    record_id: asString(record.id),
    payload_sha256:
      asString(metadata.immutable_record_payload_sha256) ||
      asString(record.payload_sha256),
    occurred_at:
      asNumber(record.source_timestamp) ??
      asNumber(record.timestamp) ??
      Date.now(),
  };
  const events: MoonSleepShopifyOrderEvent[] = [];
  if (asString(row.cancelled_at)) {
    const cancelledAt = Date.parse(asString(row.cancelled_at));
    events.push({
      ...base,
      event: "cancellation",
      event_at: Number.isFinite(cancelledAt) ? cancelledAt : base.occurred_at,
      key: `cancellation:${orderId}`,
    });
  }
  if (
    asString(row.source_name) === "shopify_draft_order" &&
    asString(row.financial_status) === "paid"
  ) {
    events.push({
      ...base,
      event: "invoice_paid",
      event_at: base.occurred_at,
      key: `invoice_paid:${orderId}`,
    });
  }
  return events;
}

export async function executeMoonSleepCustomerShopifyPoll(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const actor = moonSleepLoopActorEntityId(config);
  if (!actor) {
    throw Object.assign(
      new Error(
        "shopify poll requires loop_actor_entity_id in job configuration",
      ),
      {
        retryable: false,
      },
    );
  }
  const pagesPerRun = Number(config.pages_per_run) || DEFAULT_PAGES_PER_RUN;
  // Events that happened before this floor are history, never inputs: the cursor still advances
  // over their Records, nothing is opened for them (the first run on 2026-09-15 had no floor and
  // opened 77 loops for May–August events).
  const eventsAfterMs = asNumber(config.events_after_ms) ?? 0;
  let skippedBeforeFloor = 0;
  // The catch-up is bounded in time as well as pages: the cursor is written after the scan, so a
  // run that stops early loses nothing (the next run continues from the last page it finished).
  const softDeadlineMs =
    asNumber(config.soft_deadline_ms) ?? DEFAULT_SOFT_DEADLINE_MS;
  const startedAt = Date.now();
  let softDeadlineHit = false;
  const invoke = ctx.invoke;
  const now = ctx.now.getTime();
  const basis = await ensureMoonSleepLoopBasis(invoke, actor);
  await ensureMoonSleepInputCursorFacetDefinition(invoke, basis);
  const cursor = await readMoonSleepInputCursor(
    invoke,
    actor,
    MOONSLEEP_SHOPIFY_POLL_INPUT,
  );
  let afterScanSequence =
    asNumber(asObject(cursor?.cursor).after_scan_sequence) ?? 0;
  // Once per order and event, durably: the keys already turned into loop events never expire by
  // time (a later Record of an old cancelled order is not a new cancellation). SEEN_KEYS_LIMIT
  // is a safety valve only: at the real rate (a few cancellations and paid invoices a day) the
  // set reaches it after decades; if it ever does, the oldest processed keys go first.
  const summary = asObject(cursor?.summary);
  const seen = new Map<string, { at: number; seen_at: number }>();
  for (const entry of asList(summary.seen_events)) {
    const key = asString(entry.key);
    if (key) {
      // An entry written before seen_at existed is treated as processed now, never as old.
      seen.set(key, {
        at: asNumber(entry.at) ?? 0,
        seen_at: asNumber(entry.seen_at) ?? now,
      });
    }
  }
  for (const legacy of Array.isArray(summary.seen_keys)
    ? (summary.seen_keys as unknown[])
    : []) {
    const key = asString(legacy);
    if (key && !seen.has(key)) {
      seen.set(key, { at: now, seen_at: now });
    }
  }
  // Events whose loop write failed: retried first on every run, never dropped and never able
  // to block the scan behind them; after MAX_PENDING_ATTEMPTS they are parked as abandoned,
  // named in the output, for a human.
  const pending: MoonSleepPendingShopifyEvent[] = asList(summary.pending).map(
    (entry) => ({
      event: shopifyEventFromSummary(entry),
      attempts: asNumber(entry.attempts) ?? 0,
      last_error: asString(entry.last_error),
      first_failed_at: asNumber(entry.first_failed_at) ?? now,
    }),
  );
  const abandoned: MoonSleepPendingShopifyEvent[] = asList(
    summary.abandoned,
  ).map((entry) => ({
    event: shopifyEventFromSummary(entry),
    attempts: asNumber(entry.attempts) ?? 0,
    last_error: asString(entry.last_error),
    first_failed_at: asNumber(entry.first_failed_at) ?? now,
  }));
  const events: MoonSleepInputEvent[] = [];
  const errors: string[] = [];
  let scanned = 0;
  let pages = 0;
  let loopsTouched = 0;

  const process = async (event: MoonSleepShopifyOrderEvent): Promise<void> => {
    const identity = await invoke<{ canonical_entity_id?: unknown }>(
      "contacts.observe",
      {
        platform: "email",
        space_id: "",
        contact_id: event.customer_email,
        source_observation_id: event.record_id,
        observed_at: event.occurred_at,
        entity_name: event.customer_email,
        entity_type: "person",
      },
    );
    const counterpartyEntityId = asString(identity.canonical_entity_id);
    if (!counterpartyEntityId) {
      throw new Error("contacts.observe returned no canonical Entity");
    }
    const loop = await recordMoonSleepLoopEvent(ctx, {
      participantEmail: event.customer_email as string,
      subject: `Shopify: order ${event.order_reference}`,
      direction: "inbound",
      counterpartyEntityId,
      agentEntityId: actor,
      recordId: event.record_id,
      payloadSha256: event.payload_sha256,
      platform: "shopify",
      mailbox: null,
      threadId: null,
      occurredAt: event.occurred_at,
      counterpartyClass: "customer",
      orderRefs: [event.order_reference],
    });
    loopsTouched += 1;
    seen.set(event.key, { at: event.occurred_at, seen_at: now });
    events.push({
      source: "shopify",
      change: event.event,
      at: event.occurred_at,
      loop_id: loop.loop_id,
      order_reference: event.order_reference,
      summary: `${event.order_reference}: ${event.event === "cancellation" ? "order cancelled" : "draft-order invoice paid"} (${event.customer_email})`,
      wake: event.event === "cancellation",
    });
  };
  const park = (
    event: MoonSleepShopifyOrderEvent,
    error: unknown,
    previous?: MoonSleepPendingShopifyEvent,
  ): void => {
    const attempts = (previous?.attempts ?? 0) + 1;
    const entry: MoonSleepPendingShopifyEvent = {
      event,
      attempts,
      last_error: errorMessage(error).slice(0, 300),
      first_failed_at: previous?.first_failed_at ?? now,
    };
    errors.push(
      `${event.order_reference} ${event.event}: ${errorMessage(error)} (attempt ${attempts})`,
    );
    if (attempts >= MAX_PENDING_ATTEMPTS) {
      abandoned.push(entry);
      seen.set(event.key, { at: event.occurred_at, seen_at: now });
      errors.push(
        `${event.order_reference} ${event.event}: abandoned after ${attempts} attempts; needs a human`,
      );
    } else {
      pending.push(entry);
    }
  };

  // 1. Retries first.
  const retries = pending.splice(0, pending.length);
  for (const [index, entry] of retries.entries()) {
    if (Date.now() - startedAt >= softDeadlineMs) {
      // Out of time: the rest stay parked for the next run, untouched.
      softDeadlineHit = true;
      pending.push(...retries.slice(index));
      break;
    }
    if (entry.event.event_at < eventsAfterMs) {
      skippedBeforeFloor += 1;
      continue;
    }
    if (seen.has(entry.event.key)) {
      continue;
    }
    try {
      await process(entry.event);
    } catch (error) {
      park(entry.event, error, entry);
    }
  }

  // 2. The scan: the cursor advances over everything read; failures are parked, never rewound.
  for (; pages < pagesPerRun; pages += 1) {
    if (Date.now() - startedAt >= softDeadlineMs) {
      softDeadlineHit = true;
      break;
    }
    const page = asObject(
      await invoke("records.scan", {
        platform: "shopify",
        source_record_type: "shopify.order",
        after_scan_sequence: afterScanSequence,
        limit: PAGE_SIZE,
      }),
    );
    const records = asList(page.records);
    scanned += records.length;
    // The deadline is also checked per Record: a page cut short is not committed to the cursor
    // (its processed events are in `seen`, so re-scanning it next run is harmless).
    let pageCompleted = true;
    for (const record of records) {
      if (Date.now() - startedAt >= softDeadlineMs) {
        softDeadlineHit = true;
        pageCompleted = false;
        break;
      }
      for (const event of shopifyOrderEvents(record)) {
        if (event.event_at < eventsAfterMs) {
          skippedBeforeFloor += 1;
          continue;
        }
        if (
          seen.has(event.key) ||
          pending.some((entry) => entry.event.key === event.key)
        ) {
          continue;
        }
        if (!event.customer_email) {
          seen.set(event.key, { at: event.occurred_at, seen_at: now });
          events.push({
            source: "shopify",
            change:
              event.event === "cancellation"
                ? "cancellation:no_customer_email"
                : "invoice_paid:no_customer_email",
            at: event.occurred_at,
            loop_id: null,
            order_reference: event.order_reference,
            summary: `${event.order_reference}: ${event.event} on an order without a customer e-mail`,
            wake: false,
          });
          continue;
        }
        try {
          await process(event);
        } catch (error) {
          park(event, error);
        }
      }
    }
    if (!pageCompleted) {
      break;
    }
    const nextSequence = asNumber(page.next_scan_sequence);
    if (
      nextSequence === null ||
      nextSequence <= afterScanSequence ||
      records.length === 0
    ) {
      break;
    }
    afterScanSequence = nextSequence;
    if (records.length < PAGE_SIZE) {
      pages += 1;
      break;
    }
  }

  const seenEvents = [...seen]
    .toSorted((a, b) => a[1].seen_at - b[1].seen_at)
    .slice(-SEEN_KEYS_LIMIT)
    .map(([key, entry]) => ({ key, at: entry.at, seen_at: entry.seen_at }));
  await writeMoonSleepInputCursor(invoke, actor, MOONSLEEP_SHOPIFY_POLL_INPUT, {
    previous: cursor,
    cursor: { after_scan_sequence: afterScanSequence },
    digest: null,
    summary: {
      seen_events: seenEvents,
      pending: pending.map(pendingToSummary),
      // Every unresolved failure stays in the cursor until a human clears it: nothing is dropped.
      abandoned: abandoned.map(pendingToSummary),
      last_run_at: now,
      last_events: events.length,
    },
    updatedAt: now,
    basis,
    idempotencyKey: `${actor}:shopify:${now}`,
  });
  return {
    ok: true,
    no_effect: true,
    policy_version: MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
    after_scan_sequence: afterScanSequence,
    events_after_ms: eventsAfterMs,
    skipped_before_floor: skippedBeforeFloor,
    soft_deadline_hit: softDeadlineHit,
    pages,
    records_scanned: scanned,
    loops_touched: loopsTouched,
    pending_retries: pending.length,
    abandoned: abandoned.length,
    abandoned_events: abandoned.slice(0, MAX_EVENTS_ON_OUTPUT).map((entry) => ({
      order_reference: entry.event.order_reference,
      event: entry.event.event,
      record_id: entry.event.record_id,
      attempts: entry.attempts,
      last_error: entry.last_error,
      first_failed_at: entry.first_failed_at,
    })),
    abandoned_events_truncated: abandoned.length > MAX_EVENTS_ON_OUTPUT,
    seen_events: seen.size,
    input_events: events.slice(0, MAX_EVENTS_ON_OUTPUT),
    input_events_truncated: events.length > MAX_EVENTS_ON_OUTPUT,
    errors: errors.slice(0, 50),
  };
}
