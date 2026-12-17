import { canonicalJsonSha256 } from "./canonical-json.js";

/**
 * The Customer Operations agent's input set (Tyler, 2026-09-15: "one set of inputs or event
 * subscriptions for this agent"): every source the agent takes, how it arrives, how often, and
 * whether it wakes the agent. The Gmail subscriptions are registered per mailbox; the rest are
 * scheduled jobs that read through the inspect capability or the immutable Record scan and write
 * their findings as loop events and input events. Nothing here has a business effect.
 */
export const MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION = "2026-09-15.1";
/** The watch's own rotation cursor (an input_cursor facet instance on the loop actor). */
export const MOONSLEEP_WATCH_INPUT = "fulfillment_watch";

export const INTERNAL_MOONSLEEP_CUSTOMER_WATCH_JOB_ID =
  "jobdef_moonsleep_customer_watch_v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_WATCH_JOB_NAME =
  "moonsleep.customer_operations.watch_open_loops_v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_WATCH_SCRIPT_PATH =
  "internal://moonsleep-customer-watch-v1";
export const MOONSLEEP_CUSTOMER_WATCH_CRON = "*/5 * * * *";

export const INTERNAL_MOONSLEEP_CUSTOMER_SHOPIFY_POLL_JOB_ID =
  "jobdef_moonsleep_customer_shopify_poll_v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_SHOPIFY_POLL_JOB_NAME =
  "moonsleep.customer_operations.shopify_poll_v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_SHOPIFY_POLL_SCRIPT_PATH =
  "internal://moonsleep-customer-shopify-poll-v1";
export const MOONSLEEP_CUSTOMER_SHOPIFY_POLL_CRON = "*/10 * * * *";

export const INTERNAL_MOONSLEEP_CUSTOMER_DIGEST_POLL_SCRIPT_PATH =
  "internal://moonsleep-customer-digest-poll-v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_COHORT_POLL_JOB_NAME =
  "moonsleep.customer_operations.cohort_timing_poll_v1";
export const MOONSLEEP_CUSTOMER_COHORT_POLL_CRON = "7 * * * *";
export const INTERNAL_MOONSLEEP_CUSTOMER_NODE_COUNTS_POLL_JOB_NAME =
  "moonsleep.customer_operations.node_counts_poll_v1";
export const MOONSLEEP_CUSTOMER_NODE_COUNTS_POLL_CRON = "23 * * * *";

export const MOONSLEEP_CUSTOMER_INPUTS_TIMEOUT_MS = 4 * 60_000;
/** One-shot operator job: close loops that match a subject prefix (e.g. the 9/15 Shopify backfill). */
export const INTERNAL_MOONSLEEP_CUSTOMER_CLOSE_LOOPS_JOB_NAME =
  "moonsleep.customer_operations.close_loops_v1";
export const INTERNAL_MOONSLEEP_CUSTOMER_CLOSE_LOOPS_SCRIPT_PATH =
  "internal://moonsleep-customer-close-loops-v1";

/** The facet every watched loop carries: the last fulfillment slice per order and the last change. */
export const MOONSLEEP_LOOP_WATCH_FACET_ID =
  "moonsleep.customer_operations.loop_watch";
export const MOONSLEEP_LOOP_WATCH_FACET_VERSION = 1;
export const MOONSLEEP_LOOP_WATCH_SLOT = "watch";
export const MOONSLEEP_LOOP_WATCH_ATTRIBUTES: ReadonlyArray<{
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
}> = [
  { property_id: "orders_json", value_type: "string", required: true },
  { property_id: "checked_at", value_type: "number", required: true },
  { property_id: "last_change_at", value_type: "number", required: false },
  { property_id: "last_change_kind", value_type: "string", required: false },
  { property_id: "changes_count", value_type: "number", required: true },
  { property_id: "policy_version", value_type: "string", required: true },
];

/** One cursor facet per polled input, attached to the loop actor Entity by instance key. */
export const MOONSLEEP_INPUT_CURSOR_FACET_ID =
  "moonsleep.customer_operations.input_cursor";
export const MOONSLEEP_INPUT_CURSOR_FACET_VERSION = 1;
export const MOONSLEEP_INPUT_CURSOR_SLOT = "cursor";
export const MOONSLEEP_INPUT_CURSOR_ATTRIBUTES: ReadonlyArray<{
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
}> = [
  { property_id: "input", value_type: "string", required: true },
  { property_id: "cursor_json", value_type: "string", required: true },
  { property_id: "digest", value_type: "string", required: false },
  { property_id: "summary_json", value_type: "string", required: true },
  { property_id: "updated_at", value_type: "number", required: true },
  { property_id: "policy_version", value_type: "string", required: true },
];

export const MOONSLEEP_INPUT_SOURCES = [
  "gmail",
  "shopify",
  "fulfillment",
  "cohort_timing",
  "node_counts",
] as const;
export type MoonSleepInputSource = (typeof MOONSLEEP_INPUT_SOURCES)[number];

/** One line of the agent's input history: what arrived, from where, about which loop, and whether it wakes the agent. */
/**
 * Every change an input event can report. The field is named `change`, never `kind`: the
 * MoonSleep policy store forbids a data field named kind (dispatch specs, economics goal).
 */
export type MoonSleepInputChange =
  | MoonSleepWatchChangeKind
  | "cancellation"
  | "invoice_paid"
  | "cancellation:no_customer_email"
  | "invoice_paid:no_customer_email"
  | "cohort_timing_first_seen"
  | "cohort_timing_changed"
  | "node_counts_first_seen"
  | "node_counts_changed";

export type MoonSleepInputEvent = {
  source: MoonSleepInputSource;
  change: MoonSleepInputChange;
  /** The watch: every change seen on the order in this poll, most significant first. */
  changes?: MoonSleepWatchChangeKind[];
  at: number;
  loop_id: string | null;
  order_reference: string | null;
  summary: string;
  /** Whether this class of input is meant to wake the agent (a turn); recorded, not yet acted on. */
  wake: boolean;
};

/** The registry: every input the agent has, in one place, for the receipt and the input page. */
export const MOONSLEEP_CUSTOMER_INPUT_REGISTRY = [
  {
    input: "gmail:tyler@moonsleep.co",
    source: "gmail",
    mechanism: "record.ingested subscription → intake_v1",
    cadence: "as it arrives",
    wakes: "admitted inbound → Situation → investigation turn",
  },
  {
    input: "gmail:casey@moonsleep.co",
    source: "gmail",
    mechanism: "record.ingested subscription → intake_v1",
    cadence: "as it arrives",
    wakes: "admitted inbound → Situation → investigation turn",
  },
  {
    input: "gmail:tyler@intent-systems.com",
    source: "gmail",
    mechanism: "record.ingested subscription → intake_v1",
    cadence: "as it arrives",
    wakes: "admitted inbound → Situation → investigation turn",
  },
  {
    input: "fulfillment:open_loops",
    source: "fulfillment",
    mechanism: `${INTERNAL_MOONSLEEP_CUSTOMER_WATCH_JOB_NAME} → inspect focus=order per open-loop order (labels, carrier phase and scans, holds, timing, label exception cases)`,
    cadence: MOONSLEEP_CUSTOMER_WATCH_CRON,
    wakes:
      "recorded as input events on the loop; turns on state changes come later",
  },
  {
    input: "shopify:orders",
    source: "shopify",
    mechanism: `${INTERNAL_MOONSLEEP_CUSTOMER_SHOPIFY_POLL_JOB_NAME} → records.scan over shopify.order Records (cancellations, paid draft-order invoices)`,
    cadence: MOONSLEEP_CUSTOMER_SHOPIFY_POLL_CRON,
    wakes:
      "opens or updates the order's loop; turns on Shopify events come later",
  },
  {
    input: "cohort_timing",
    source: "cohort_timing",
    mechanism: `${INTERNAL_MOONSLEEP_CUSTOMER_COHORT_POLL_JOB_NAME} → inspect focus=cohorts digest`,
    cadence: MOONSLEEP_CUSTOMER_COHORT_POLL_CRON,
    wakes: "recorded as an input event when the cohort table changes",
  },
  {
    input: "node_counts",
    source: "node_counts",
    mechanism: `${INTERNAL_MOONSLEEP_CUSTOMER_NODE_COUNTS_POLL_JOB_NAME} → inspect focus=node_counts digest`,
    cadence: MOONSLEEP_CUSTOMER_NODE_COUNTS_POLL_CRON,
    wakes: "recorded as an input event when a node's counts change",
  },
  {
    input: "alibaba",
    source: "none",
    mechanism:
      "not subscribed (Tyler, 2026-09-15: the agent does not pull Surewal chats)",
    cadence: "-",
    wakes: "-",
  },
  {
    input: "ops_alert_mail",
    source: "none",
    mechanism:
      "not subscribed (Tyler, 2026-09-15); automated senders are skipped by the intake",
    cadence: "-",
    wakes: "-",
  },
  {
    input: "node_receipts_and_calendar",
    source: "none",
    mechanism:
      "no ops API endpoint yet (2026-09-15); scoped after the input set is complete",
    cadence: "-",
    wakes: "-",
  },
] as const;

export const MOONSLEEP_WATCH_CHANGE_KINDS = [
  "order_first_seen",
  "shipment_added",
  "label_printed",
  "label_gone",
  "relabelled",
  "carrier_picked_up",
  "carrier_exception",
  "delivered",
  "hold_placed",
  "hold_released",
  "timing_changed",
  "case_opened",
  "case_transition",
  "carrier_phase_changed",
  "tracking_updated",
  "estimate_changed",
  "shipment_status_changed",
  "order_status_changed",
  // Tyler 2026-09-23 ("add cancels, refunds and swaps"): what another agent or Tyler did to the order.
  "order_cancelled",
  "refunded",
  "lines_changed",
  "other_change",
] as const;
export type MoonSleepWatchChangeKind =
  (typeof MOONSLEEP_WATCH_CHANGE_KINDS)[number];

/** Change kinds that are meant to wake the agent (plan v4 activation budget); recorded for now. */
export const MOONSLEEP_WATCH_WAKE_KINDS: ReadonlySet<MoonSleepWatchChangeKind> =
  new Set([
    "carrier_exception",
    "delivered",
    "hold_placed",
    "hold_released",
    "case_opened",
    "case_transition",
    "label_printed",
    "label_gone",
    "relabelled",
    "carrier_phase_changed",
    "order_cancelled",
    "refunded",
    "lines_changed",
  ]);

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
function asNullableString(value: unknown): string | null {
  const text = asString(value);
  return text || null;
}

export type MoonSleepOrderWatchLabel = {
  tracking_number: string | null;
  status: string | null;
  carrier: string | null;
  carrier_phase: string | null;
  carrier_picked_up: boolean;
  latest_carrier_event_at: string | null;
  actual_delivery_date: string | null;
  estimated_delivery_date: string | null;
  case_state: string | null;
  case_next_action: string | null;
};
export type MoonSleepOrderWatchShipment = {
  customer_shipment_id: string;
  status: string | null;
  package_status: string | null;
  labelled: boolean;
  active_label_count: number;
  carrier_scanned: boolean;
  latest_tracking_at: string | null;
  labels: MoonSleepOrderWatchLabel[];
};
export type MoonSleepOrderWatchSlice = {
  order_reference: string;
  order_status: string | null;
  shipments: MoonSleepOrderWatchShipment[];
  holds: Array<{ owed_item_id: string; hold_status: string }>;
  timing: Array<{
    owed_item_id: string;
    likely: string | null;
    earliest: string | null;
    latest: string | null;
  }>;
  /** Since 2026-09-23 (absent on older snapshots, which then count as unknown, never as changed): */
  /** each owed item as "id:color-or-sku:debt status", so a swap or a partial cancel shows; */
  lines?: string[];
  /** Shopify's cancelled flag and the amount refunded so far. */
  cancelled?: boolean;
  refunded?: string | null;
};

/** The bounded fulfillment slice of one inspect focus=order answer; only what the watch diffs. */
export function moonSleepOrderWatchSlice(
  orderReference: string,
  payload: Record<string, unknown>,
): MoonSleepOrderWatchSlice {
  const order = asObject(payload.order);
  const shipments = asList(payload.shipments)
    .slice(0, 20)
    .map((shipment) => {
      const pkg = asObject(shipment.package);
      return {
        customer_shipment_id: asString(shipment.customer_shipment_id),
        status: asNullableString(shipment.status),
        package_status: asNullableString(pkg.status),
        labelled: pkg.labelled === true,
        active_label_count: Number(pkg.active_label_count) || 0,
        carrier_scanned: pkg.carrier_scanned === true,
        latest_tracking_at: asNullableString(pkg.latest_tracking_at),
        labels: asList(pkg.labels)
          .slice(0, 10)
          .map((label) => {
            const exception = asObject(label.label_exception);
            return {
              tracking_number: asNullableString(label.tracking_number),
              status: asNullableString(label.status),
              carrier: asNullableString(label.carrier),
              carrier_phase: asNullableString(label.carrier_phase),
              carrier_picked_up: label.carrier_picked_up === true,
              latest_carrier_event_at: asNullableString(
                label.latest_carrier_event_at,
              ),
              actual_delivery_date: asNullableString(
                label.actual_delivery_date,
              ),
              estimated_delivery_date: asNullableString(
                label.estimated_delivery_date,
              ),
              case_state: asNullableString(exception.case_state),
              case_next_action: asNullableString(exception.next_action),
            };
          }),
      };
    })
    .toSorted((a, b) =>
      a.customer_shipment_id.localeCompare(b.customer_shipment_id),
    );
  // inspect focus=order returns the owed units as `units` (shapeOrderReadback); the hold
  // vocabulary of the fulfillment system is held | released (HOLD_STATUSES).
  const items = asList(
    payload.units ?? payload.items ?? payload.owed_items,
  ).slice(0, 40);
  const holds = items
    .filter((item) => asString(item.hold_status) === "held")
    .map((item) => ({
      owed_item_id: asString(item.owed_item_id),
      hold_status: asString(item.hold_status),
    }))
    .toSorted((a, b) => a.owed_item_id.localeCompare(b.owed_item_id));
  const timing = items
    .map((item) => {
      const expected = asObject(item.expected);
      return {
        owed_item_id: asString(item.owed_item_id),
        likely: asNullableString(expected.likely),
        earliest: asNullableString(expected.earliest),
        latest: asNullableString(expected.latest),
      };
    })
    .filter(
      (row) => row.owed_item_id && (row.likely || row.earliest || row.latest),
    )
    .toSorted((a, b) => a.owed_item_id.localeCompare(b.owed_item_id));
  const lines = items
    .map((item) => `${asString(item.owed_item_id)}:${asString(item.colour) || asString(item.sku) || asString(item.line_title)}:${asString(item.debt_status)}`)
    .filter((line) => !line.startsWith(":"))
    .toSorted();
  const shopify = asObject(payload.shopify);
  return {
    order_reference: orderReference,
    order_status:
      asNullableString(order.status) ??
      asNullableString(order.fulfillment_status),
    shipments,
    holds,
    timing,
    lines,
    cancelled: shopify.cancelled === true,
    refunded: asNullableString(shopify.refunded),
  };
}

export function moonSleepOrderWatchDigest(
  slice: MoonSleepOrderWatchSlice,
): string {
  return canonicalJsonSha256(slice);
}

/**
 * What changed between two slices of one order, most significant first. A first sighting is its
 * own kind so the watch does not narrate an order's whole history as "changes".
 */
function activeTrackingNumbers(
  shipment: MoonSleepOrderWatchShipment,
): string[] {
  return shipment.labels
    .filter(
      (label) =>
        label.tracking_number && !/void|cancel/iu.test(label.status ?? ""),
    )
    .map((label) => label.tracking_number as string);
}

export function classifyMoonSleepOrderChange(
  previous: MoonSleepOrderWatchSlice | null,
  next: MoonSleepOrderWatchSlice,
): MoonSleepWatchChangeKind[] {
  if (!previous) {
    return ["order_first_seen"];
  }
  const kinds = new Set<MoonSleepWatchChangeKind>();
  const prevShipments = new Map(
    previous.shipments.map((s) => [s.customer_shipment_id, s]),
  );
  for (const shipment of next.shipments) {
    const before = prevShipments.get(shipment.customer_shipment_id);
    if (!before) {
      kinds.add("shipment_added");
      if (shipment.labelled) {
        kinds.add("label_printed");
      }
      continue;
    }
    // Labels are compared by identity (tracking number), never by count alone: a relabel that
    // replaces one active label with another keeps the count and must still be seen.
    const prevActive = new Set(activeTrackingNumbers(before));
    const nextActive = new Set(activeTrackingNumbers(shipment));
    const printed =
      [...nextActive].some((t) => !prevActive.has(t)) ||
      shipment.active_label_count > before.active_label_count;
    const gone =
      [...prevActive].some((t) => !nextActive.has(t)) ||
      shipment.active_label_count < before.active_label_count;
    if (printed && gone) {
      kinds.add("relabelled");
    } else if (printed) {
      kinds.add("label_printed");
    } else if (gone) {
      kinds.add("label_gone");
    }
    if (
      shipment.status !== before.status ||
      shipment.package_status !== before.package_status
    ) {
      kinds.add("shipment_status_changed");
    }
    const prevLabels = new Map(
      before.labels.map((l) => [l.tracking_number ?? "", l] as const),
    );
    for (const label of shipment.labels) {
      const was = prevLabels.get(label.tracking_number ?? "");
      // Tracking movement, named: the carrier's phase, its latest event, its estimate.
      if (was && label.carrier_phase !== was.carrier_phase) {
        kinds.add("carrier_phase_changed");
      }
      if (
        was &&
        label.latest_carrier_event_at !== was.latest_carrier_event_at
      ) {
        kinds.add("tracking_updated");
      }
      if (
        was &&
        label.estimated_delivery_date !== was.estimated_delivery_date
      ) {
        kinds.add("estimate_changed");
      }
      if (label.carrier_picked_up && !(was?.carrier_picked_up ?? false)) {
        kinds.add("carrier_picked_up");
      }
      if (label.actual_delivery_date && !was?.actual_delivery_date) {
        kinds.add("delivered");
      }
      if (
        label.carrier_phase &&
        /exception|return|rts|undeliverable|refused|damaged|lost/iu.test(
          label.carrier_phase,
        ) &&
        label.carrier_phase !== (was?.carrier_phase ?? null)
      ) {
        kinds.add("carrier_exception");
      }
      if (label.case_state && !was?.case_state) {
        kinds.add("case_opened");
      } else if (
        label.case_state &&
        was?.case_state &&
        label.case_state !== was.case_state
      ) {
        kinds.add("case_transition");
      }
    }
  }
  const prevHolds = new Set(
    previous.holds.map((h) => `${h.owed_item_id}:${h.hold_status}`),
  );
  const nextHolds = new Set(
    next.holds.map((h) => `${h.owed_item_id}:${h.hold_status}`),
  );
  if ([...nextHolds].some((h) => !prevHolds.has(h))) {
    kinds.add("hold_placed");
  }
  if ([...prevHolds].some((h) => !nextHolds.has(h))) {
    kinds.add("hold_released");
  }
  if (
    canonicalJsonSha256(previous.timing) !== canonicalJsonSha256(next.timing)
  ) {
    kinds.add("timing_changed");
  }
  if (previous.order_status !== next.order_status) {
    kinds.add("order_status_changed");
  }
  // The 2026-09-23 fields compare only against a snapshot that has them: an older snapshot never reads
  // as a change (the first pass after the roll would otherwise re-draft every open case).
  if (previous.cancelled !== undefined && next.cancelled === true && previous.cancelled !== true) {
    kinds.add("order_cancelled");
  }
  if (previous.refunded !== undefined && (Number(next.refunded) || 0) > (Number(previous.refunded) || 0)) {
    kinds.add("refunded");
  }
  if (previous.lines !== undefined && canonicalJsonSha256(previous.lines) !== canonicalJsonSha256(next.lines ?? [])) {
    kinds.add("lines_changed");
  }
  const comparable =
    previous.lines === undefined ? { ...next, lines: undefined, cancelled: undefined, refunded: undefined } : next;
  if (
    kinds.size === 0 &&
    moonSleepOrderWatchDigest(previous) !== moonSleepOrderWatchDigest(comparable)
  ) {
    kinds.add("other_change");
  }
  const order = MOONSLEEP_WATCH_CHANGE_KINDS;
  return [...kinds].toSorted((a, b) => order.indexOf(a) - order.indexOf(b));
}

/** The one-line summary the input history shows for a change. */
export function summarizeMoonSleepOrderChange(
  slice: MoonSleepOrderWatchSlice,
  kinds: readonly MoonSleepWatchChangeKind[],
): string {
  const labelled = slice.shipments.filter((s) => s.labelled).length;
  const scanned = slice.shipments.filter((s) => s.carrier_scanned).length;
  const delivered = slice.shipments.filter((s) =>
    s.labels.some((l) => Boolean(l.actual_delivery_date)),
  ).length;
  const cases = slice.shipments.flatMap((s) =>
    s.labels.map((l) => l.case_state).filter(Boolean),
  );
  return `${slice.order_reference}: ${kinds.join(", ")}; shipments ${slice.shipments.length}, labelled ${labelled}, scanned ${scanned}, delivered ${delivered}, holds ${slice.holds.length}${cases.length > 0 ? `, cases ${cases.join("/")}` : ""}`;
}

export function moonSleepInputCursorAttachmentId(
  actorEntityId: string,
  input: string,
): string {
  return `${actorEntityId}:input_cursor:${input}`;
}

export function moonSleepLoopWatchAttachmentId(loopId: string): string {
  return `${loopId}:watch`;
}
