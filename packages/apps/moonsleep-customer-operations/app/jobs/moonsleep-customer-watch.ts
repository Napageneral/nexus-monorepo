import type { JobScriptContext } from "./runtime.js";
import { MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID } from "./runtime.js";
import {
  MOONSLEEP_CASEY_MAILBOXES,
  MOONSLEEP_TYLER_MAILBOX,
} from "./moonsleep-communication-projector.js";
import {
  ensureMoonSleepInputCursorFacetDefinition,
  readMoonSleepInputCursor,
  writeMoonSleepInputCursor,
} from "./moonsleep-customer-input-cursor.js";
import {
  classifyMoonSleepOrderChange,
  MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  MOONSLEEP_WATCH_INPUT,
  MOONSLEEP_LOOP_WATCH_ATTRIBUTES,
  MOONSLEEP_LOOP_WATCH_FACET_ID,
  MOONSLEEP_LOOP_WATCH_FACET_VERSION,
  MOONSLEEP_LOOP_WATCH_SLOT,
  MOONSLEEP_WATCH_WAKE_KINDS,
  moonSleepLoopWatchAttachmentId,
  moonSleepOrderWatchDigest,
  moonSleepOrderWatchSlice,
  summarizeMoonSleepOrderChange,
  type MoonSleepInputEvent,
  type MoonSleepOrderWatchSlice,
} from "./moonsleep-customer-inputs-contract.js";
import {
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
  MOONSLEEP_LOOP_STATE_DOMAIN_SCOPE,
  moonSleepLoopActorEntityId,
} from "./moonsleep-customer-loops-contract.js";
import {
  ensureMoonSleepLoopBasis,
  updateMoonSleepLoopState,
  type MoonSleepLoopBasis,
  type MoonSleepLoopState,
} from "./moonsleep-customer-loops.js";
import {
  ensureOperationsFacetDefinition,
  listLoopStates,
  writeOperationsFacet,
} from "./operations-loops.js";
import { asObject, asString, asNumber, errorMessage } from "./operations-values.js";

/**
 * The open-loop watch (plan v4 "scoped carrier feed" + portal state + holds + timing): every few
 * minutes, for every open loop with order references, read the canonical order through the inspect
 * capability, diff the bounded fulfillment slice against the loop's watch facet, and record what
 * changed as input events on the run and on the loop. No business effect; no turn is queued yet
 * (the change kinds that should wake the agent are marked wake=true on the events).
 */
export const MOONSLEEP_CUSTOMER_WATCH_RUNTIME_METHOD_ALLOWLIST: readonly string[] = [
  "facets.attachments.create",
  "facets.attachments.get",
  "facets.attachments.list",
  "facets.attachments.revise",
  "facets.definitions.create",
  "facets.definitions.get",
  "graph.configurations.register",
  MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID,
].toSorted((a, b) => a.localeCompare(b));

/**
 * CS-OP-4 (Tyler 2026-09-23, "sure yeah"): an open case whose order moved gets a fresh draft. The
 * case's last investigated message is admitted again through the Situation job, the path a live
 * inbound takes, so the new Situation reads the order as it is now. Only a customer case whose ball
 * is ours and whose latest message is the one investigated, and at most once per case in six hours
 * (the idempotency key's window). 2026-09-22: drafts for two customers still said "awaiting pickup"
 * hours after UPS had scanned their boxes.
 */
export const MOONSLEEP_REDRAFT_WINDOW_MS = 6 * 60 * 60_000;
const REDRAFT_TRIAGE: ReadonlySet<string> = new Set([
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
  "other_customer",
]);

/**
 * Why a case is re-drafted: its order moved (CS-OP-4), or Casey handed the conversation to Tyler and
 * the draft is still signed as her (CS-P47 as amended 2026-09-23). A hand-off re-drafts once per
 * customer message: the key has no time window.
 */
export type MoonSleepRedraftReason = "order_changed" | "handoff";

/** A draft that signs off as Casey ("Best,\nCasey"). */
export function isDraftSignedCasey(draft: string): boolean {
  return /(?:^|\n)\s*Casey\s*$/u.test(draft.trim());
}

export async function redraftOpenCase(
  invoke: JobScriptContext["invoke"],
  situationJobId: string,
  state: Pick<
    MoonSleepLoopState,
    | "loop_id"
    | "state"
    | "ball"
    | "last_triage"
    | "last_investigation_run_id"
    | "last_inbound_at"
    | "last_outbound_at"
  >,
  now: number,
  reason: MoonSleepRedraftReason = "order_changed",
): Promise<Record<string, unknown>> {
  const loopId = state.loop_id;
  if (state.state !== "open") {
    return { loop_id: loopId, skipped: "the case is closed" };
  }
  if (!state.last_triage || !REDRAFT_TRIAGE.has(state.last_triage)) {
    return {
      loop_id: loopId,
      skipped: `not a customer case (${state.last_triage ?? "no triage"})`,
    };
  }
  if (!state.last_investigation_run_id) {
    return { loop_id: loopId, skipped: "no investigation yet" };
  }
  const run = asObject(
    asObject(await invoke("jobs.runs.get", { id: state.last_investigation_run_id })).run,
  );
  let runInput: Record<string, unknown> = {};
  let runOutput: Record<string, unknown> = {};
  try {
    runInput = asObject(JSON.parse(asString(run.input_json) || "{}"));
    runOutput = asObject(JSON.parse(asString(run.output_json) || "{}"));
  } catch {
    return { loop_id: loopId, skipped: "the last investigation's input is unreadable" };
  }
  // Answered since the draft: a send of ours after the investigation's evidence cutoff. The ball is not the
  // test: before 2026-09-23 the autoresponder, seconds after the customer's message, handed the ball back
  // to the customer on cases nobody had answered.
  const draftedAt =
    Date.parse(asString(runOutput.evidence_cutoff) || asString(runInput.evidence_cutoff)) || 0;
  if (state.last_outbound_at && draftedAt && state.last_outbound_at > draftedAt) {
    return { loop_id: loopId, skipped: "we sent a reply after the draft" };
  }
  // Only a case whose last investigation drafted a reply: one that found nothing owed (answered before it
  // ran, or a thank-you) has no draft to refresh. 2026-09-23 13:50Z: Dellon's case was re-drafted although
  // Tyler had answered it at 01:29Z; the re-run after his reply had rightly written no draft.
  const draft = asString(
    asObject(asObject(asObject(runOutput.proposal).envelope).proposed_response).draft,
  ).trim();
  if (!draft) {
    return { loop_id: loopId, skipped: "the last investigation drafted no reply" };
  }
  if (reason === "handoff" && !isDraftSignedCasey(draft)) {
    return { loop_id: loopId, skipped: "the draft is already Tyler's" };
  }
  const situation = asObject(runInput.situation);
  const logicalMessageId =
    asString(situation.logical_message_id) || asString(runInput.logical_message_id);
  const communicationStreamId = asString(situation.communication_stream_id);
  const customerEntityId =
    asString(asObject(situation.customer).entity_id) || asString(runInput.customer_entity_id);
  if (!logicalMessageId || !communicationStreamId || !customerEntityId) {
    return {
      loop_id: loopId,
      skipped: "the last investigation names no message, stream or customer",
    };
  }
  const evidence = asObject(situation.loop_evidence);
  const investigatedAt = Number(evidence.occurred_at) || 0;
  if (state.last_inbound_at && investigatedAt && state.last_inbound_at > investigatedAt) {
    return { loop_id: loopId, skipped: "a newer message is on its way to its own investigation" };
  }
  const idempotencyKey =
    reason === "handoff"
      ? `moonsleep:customer-situation:handoff:${logicalMessageId}`
      : `moonsleep:customer-situation:redraft:${logicalMessageId}:${Math.floor(now / MOONSLEEP_REDRAFT_WINDOW_MS)}`;
  try {
    const invoked = asObject(
      await invoke("jobs.invoke", {
        job_id: situationJobId,
        trigger_source:
          reason === "handoff" ? "moonsleep_casey_handoff" : "moonsleep_order_changed",
        input: {
          logical_message_id: logicalMessageId,
          communication_stream_id: communicationStreamId,
          customer_entity_id: customerEntityId,
          counterparty_class: asString(situation.counterparty_class) || "customer",
          loop_id: asString(situation.loop_id) || loopId,
          loop_evidence: Object.keys(evidence).length > 0 ? evidence : null,
        },
        max_attempts: 4,
        idempotency_key: idempotencyKey,
      }),
    );
    return {
      loop_id: loopId,
      logical_message_id: logicalMessageId,
      reason,
      situation_run_id: asString(asObject(invoked.run).id) || null,
      replayed: invoked.replayed === true,
    };
  } catch (error) {
    if (errorMessage(error).includes("idempotency_key_payload_mismatch")) {
      return { loop_id: loopId, logical_message_id: logicalMessageId, replayed: true };
    }
    throw error;
  }
}

const DEFAULT_MAX_LOOPS = 400;
const DEFAULT_MAX_ORDERS_PER_LOOP = 3;
const DEFAULT_MAX_INSPECTS = 150;
/** Stop inspecting well before the job timeout (4 min): the rotation cursor carries the rest. */
const DEFAULT_SOFT_DEADLINE_MS = 120_000;
const MAX_EVENTS_ON_OUTPUT = 200;
const WRITE_ATTEMPTS = 3;

type Invoke = JobScriptContext["invoke"];

function isNotFound(error: unknown): boolean {
  return /not_found|not found/iu.test(errorMessage(error));
}
function isConflict(error: unknown): boolean {
  return /revision_conflict|revision is stale|revision stale|already has an active attachment|already_exists|already exists/iu.test(
    errorMessage(error),
  );
}

type WatchFacet = {
  attachment_id: string | null;
  revision: number | null;
  orders: Record<string, { digest: string; slice: MoonSleepOrderWatchSlice; seen_at: number }>;
  checked_at: number;
  last_change_at: number | null;
  last_change_kind: string | null;
  changes_count: number;
};

export function ensureMoonSleepLoopWatchFacetDefinition(invoke: Invoke, basis: MoonSleepLoopBasis) {
  return ensureOperationsFacetDefinition(
    invoke,
    basis,
    MOONSLEEP_CUSTOMER_LOOP_PROFILE,
    {
      id: MOONSLEEP_LOOP_WATCH_FACET_ID,
      version: MOONSLEEP_LOOP_WATCH_FACET_VERSION,
      name: "Customer Operations loop watch",
      slot: MOONSLEEP_LOOP_WATCH_SLOT,
      attributes: MOONSLEEP_LOOP_WATCH_ATTRIBUTES,
    },
    "watch",
  );
}

export async function readMoonSleepLoopWatch(
  invoke: Invoke,
  loopId: string,
): Promise<WatchFacet | null> {
  try {
    const got = asObject(
      await invoke("facets.attachments.get", {
        id: moonSleepLoopWatchAttachmentId(loopId),
      }),
    );
    const attachment = asObject(got.attachment);
    if (Object.keys(attachment).length === 0) {
      return null;
    }
    const values = asObject(attachment.values);
    let orders: WatchFacet["orders"] = {};
    try {
      orders = JSON.parse(asString(values.orders_json) || "{}") as WatchFacet["orders"];
    } catch {
      orders = {};
    }
    return {
      attachment_id: asString(attachment.id) || null,
      revision: asNumber(attachment.revision),
      orders,
      checked_at: asNumber(values.checked_at) ?? 0,
      last_change_at: asNumber(values.last_change_at),
      last_change_kind: asString(values.last_change_kind) || null,
      changes_count: asNumber(values.changes_count) ?? 0,
    };
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

async function writeMoonSleepLoopWatch(
  invoke: Invoke,
  loopId: string,
  previous: WatchFacet | null,
  next: Omit<WatchFacet, "attachment_id" | "revision">,
  basis: MoonSleepLoopBasis,
  idempotencyKey: string,
): Promise<number | null> {
  const values: Record<string, string | number> = {
    orders_json: JSON.stringify(next.orders),
    checked_at: next.checked_at,
    changes_count: next.changes_count,
    policy_version: MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  };
  if (next.last_change_at !== null) {
    values.last_change_at = next.last_change_at;
  }
  if (next.last_change_kind) {
    values.last_change_kind = next.last_change_kind;
  }
  return writeOperationsFacet(invoke, previous, {
    id: moonSleepLoopWatchAttachmentId(loopId),
    facet_definition_id: MOONSLEEP_LOOP_WATCH_FACET_ID,
    definition_version: MOONSLEEP_LOOP_WATCH_FACET_VERSION,
    subject_class: "nex.loop",
    subject_id: loopId,
    domain_scope: MOONSLEEP_LOOP_STATE_DOMAIN_SCOPE,
    attachment_slot: MOONSLEEP_LOOP_WATCH_SLOT,
    instance_key: null,
    effective_from: next.checked_at,
    values,
    observation_refs: [],
    basis,
    idempotency_key: idempotencyKey,
  });
}

/**
 * An open customer case on our side of the ball (ours, or waiting on Tyler's call) whose conversation is
 * in Casey's mailbox and, since her hand-off, in Tyler's: the only loops the hand-off re-draft reads a run
 * for. 2026-09-23 17:08Z: three of the first live hand-offs were on loops whose ball was "tyler".
 */
export function isHandedToTyler(
  state: Pick<
    MoonSleepLoopState,
    "state" | "ball" | "last_triage" | "last_investigation_run_id" | "mailboxes"
  >,
): boolean {
  const mailboxes = state.mailboxes.map((entry) => entry.toLowerCase());
  return (
    state.state === "open" &&
    state.ball !== "them" &&
    Boolean(state.last_investigation_run_id) &&
    Boolean(state.last_triage && REDRAFT_TRIAGE.has(state.last_triage)) &&
    mailboxes.includes(MOONSLEEP_TYLER_MAILBOX) &&
    mailboxes.some((entry) => MOONSLEEP_CASEY_MAILBOXES.has(entry))
  );
}

export async function executeMoonSleepCustomerWatch(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const actor = moonSleepLoopActorEntityId(config);
  if (!actor) {
    throw Object.assign(
      new Error("customer watch requires loop_actor_entity_id in job configuration"),
      {
        retryable: false,
      },
    );
  }
  const maxLoops = Number(config.max_loops) || DEFAULT_MAX_LOOPS;
  const maxOrdersPerLoop = Number(config.max_orders_per_loop) || DEFAULT_MAX_ORDERS_PER_LOOP;
  const maxInspects = Number(config.max_inspects) || DEFAULT_MAX_INSPECTS;
  const softDeadlineMs = Number(config.soft_deadline_ms) || DEFAULT_SOFT_DEADLINE_MS;
  const now = ctx.now.getTime();
  const startedAt = Date.now();
  const invoke = ctx.invoke;
  const basis = await ensureMoonSleepLoopBasis(invoke, actor);
  await ensureMoonSleepLoopWatchFacetDefinition(invoke, basis);
  await ensureMoonSleepInputCursorFacetDefinition(invoke, basis);
  const rotation = await readMoonSleepInputCursor(invoke, actor, MOONSLEEP_WATCH_INPUT);
  const afterLoopId = asString(asObject(rotation?.cursor).after_loop_id);

  const maxPages = config.max_pages === undefined ? undefined : Number(config.max_pages);
  if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
    throw Object.assign(new Error("max_pages must be a positive integer"), { retryable: false });
  }
  const discovery = await listLoopStates(invoke, MOONSLEEP_CUSTOMER_LOOP_PROFILE, maxPages);
  const loopStates = discovery.states;
  const openLoops = loopStates.filter(({ state }) => state.state === "open");
  const candidates = openLoops
    .filter(({ state }) => state.order_refs.length > 0)
    .toSorted((a, b) => a.loopId.localeCompare(b.loopId));
  // Rotation: continue after the loop the previous run stopped at and wrap around, so a run
  // budget (inspects, soft deadline) never starves the loops at the end of the list.
  const startIndex = afterLoopId ? candidates.findIndex(({ loopId }) => loopId > afterLoopId) : 0;
  const ordered =
    startIndex > 0
      ? [...candidates.slice(startIndex), ...candidates.slice(0, startIndex)]
      : candidates;
  const events: MoonSleepInputEvent[] = [];
  const errors: string[] = [];
  if (discovery.truncated) {
    errors.push(`discovery truncated at ${maxPages} pages of state facets; raise max_pages`);
  }
  const loopsWithOrders = candidates.length;
  const situationJobId = asString(config.situation_job_id);
  const redrafts: Record<string, unknown>[] = [];
  let inspects = 0;
  let changes = 0;
  let loopsChecked = 0;
  let lastLoopId: string | null = null;
  let budgetExhausted = false;
  for (const { loopId, state } of ordered) {
    if (loopsChecked >= maxLoops || Date.now() - startedAt >= softDeadlineMs) {
      budgetExhausted = true;
      break;
    }
    // Orders least recently checked first (never seen = first): the loop's watch facet remembers
    // when each order last changed, so a loop with more orders than one run's cap is still
    // covered in full over successive runs, and a run budget never leaves an order behind for
    // good. The deadline is checked between loops: one loop is at most maxOrdersPerLoop
    // inspects of 8 s each, well inside the margin to the job timeout.
    const previousWatch = await readMoonSleepLoopWatch(invoke, loopId);
    const orderRefs = [...state.order_refs]
      .toSorted(
        (x, y) =>
          (previousWatch?.orders[x]?.seen_at ?? 0) - (previousWatch?.orders[y]?.seen_at ?? 0),
      )
      .slice(0, maxOrdersPerLoop);
    const room = maxInspects - inspects;
    if (room < orderRefs.length && inspects > 0) {
      budgetExhausted = true;
      break;
    }
    lastLoopId = loopId;
    // A loop with more orders than one run's cap rotates through them; for that to work the
    // facet must remember unchanged inspections too (seen_at advances, so the least recently
    // checked order is always next). Loops within the cap are fully inspected every run and
    // never write for an unchanged order, which keeps facet revisions to real changes.
    const rotates = state.order_refs.length > maxOrdersPerLoop;
    // 1. Inspect each order once; a write retry below never inspects again.
    const inspected: Array<{
      orderRef: string;
      slice: MoonSleepOrderWatchSlice;
      digest: string;
    }> = [];
    for (const orderRef of orderRefs.slice(0, Math.max(room, 1))) {
      inspects += 1;
      try {
        const answer = asObject(
          await invoke(MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID, {
            focus: "order",
            customer_entity_id: state.counterparty_entity_id,
            order_id: orderRef,
          }),
        );
        if (asString(answer.status) !== "ok") {
          continue;
        }
        const slice = moonSleepOrderWatchSlice(orderRef, answer);
        inspected.push({
          orderRef,
          slice,
          digest: moonSleepOrderWatchDigest(slice),
        });
      } catch (error) {
        errors.push(`${loopId} ${orderRef}: inspect ${errorMessage(error)}`);
      }
    }
    // 2. Diff against the loop's watch facet and write; a revision conflict re-reads and
    //    re-diffs the same inspections (never a second inspect, never a half-written loop).
    let wakeChanges = 0;
    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
      const previous = attempt === 1 ? previousWatch : await readMoonSleepLoopWatch(invoke, loopId);
      const orders = { ...previous?.orders };
      const loopEvents: MoonSleepInputEvent[] = [];
      let newHolds: string[] = [];
      let rotated = false;
      for (const { orderRef, slice, digest } of inspected) {
        const before = orders[orderRef] ?? null;
        if (before && before.digest === digest) {
          if (rotates) {
            orders[orderRef] = { ...before, seen_at: now };
            rotated = true;
          }
          continue;
        }
        const kinds = classifyMoonSleepOrderChange(before ? before.slice : null, slice);
        orders[orderRef] = { digest, slice, seen_at: now };
        if (kinds.length === 0) {
          // Only the snapshot's shape moved (fields added 2026-09-23): store it, record no change.
          rotated = true;
          continue;
        }
        if (kinds.includes("hold_placed")) {
          newHolds = [...newHolds, ...slice.holds.map((h) => h.owed_item_id)];
        }
        loopEvents.push({
          source: "fulfillment",
          change: kinds[0] ?? "other_change",
          changes: kinds,
          at: now,
          loop_id: loopId,
          order_reference: orderRef,
          summary: summarizeMoonSleepOrderChange(slice, kinds),
          wake: kinds.some((kind) => MOONSLEEP_WATCH_WAKE_KINDS.has(kind)),
        });
      }
      const realChanges = loopEvents.filter((event) => event.change !== "order_first_seen");
      const next = {
        orders,
        checked_at: now,
        last_change_at: realChanges.length > 0 ? now : (previous?.last_change_at ?? null),
        last_change_kind:
          realChanges.length > 0
            ? (realChanges[0]?.change ?? null)
            : (previous?.last_change_kind ?? null),
        changes_count: (previous?.changes_count ?? 0) + realChanges.length,
      };
      if (!previous || loopEvents.length > 0 || rotated) {
        try {
          await writeMoonSleepLoopWatch(
            invoke,
            loopId,
            previous,
            next,
            basis,
            `${loopId}:watch:${now}:${attempt}`,
          );
        } catch (error) {
          if (isConflict(error) && attempt < WRITE_ATTEMPTS) {
            continue;
          }
          errors.push(`${loopId}: watch write ${errorMessage(error)}`);
        }
        if (newHolds.length > 0) {
          try {
            await updateMoonSleepLoopState(ctx, {
              loopId,
              agentEntityId: actor,
              patch: { hold_refs: newHolds },
              evidenceRecordId: state.last_event_record_id,
              idempotencyKey: `${loopId}:watch-holds:${now}`,
            });
          } catch (error) {
            errors.push(`${loopId}: hold refs ${errorMessage(error)}`);
          }
        }
      }
      loopsChecked += 1;
      changes += realChanges.length;
      events.push(...loopEvents);
      wakeChanges = realChanges.filter((event) => event.wake).length;
      break;
    }
    // 3. CS-OP-4: a change that makes the case's draft stale re-drafts it (see redraftOpenCase).
    if (wakeChanges > 0 && situationJobId) {
      try {
        redrafts.push(await redraftOpenCase(invoke, situationJobId, state, now));
      } catch (error) {
        errors.push(`${loopId}: redraft ${errorMessage(error)}`);
      }
    }
  }
  // 4. A conversation Casey handed to Tyler (her send copied tyler@) whose draft is still signed as her
  // gets his draft, once per customer message; order or no order. 2026-09-23: five cases Casey handed to
  // him ("Adding Tyler to help get that canceled and refunded") carried drafts signed "Casey".
  if (situationJobId) {
    for (const { loopId, state } of openLoops) {
      if (!isHandedToTyler(state)) {
        continue;
      }
      try {
        const result = await redraftOpenCase(invoke, situationJobId, state, now, "handoff");
        if (result.skipped !== "the draft is already Tyler's") {
          redrafts.push(result);
        }
      } catch (error) {
        errors.push(`${loopId}: handoff redraft ${errorMessage(error)}`);
      }
    }
  }
  const rotationAfterLoopId = budgetExhausted ? lastLoopId : null;
  try {
    await writeMoonSleepInputCursor(invoke, actor, MOONSLEEP_WATCH_INPUT, {
      previous: rotation,
      cursor: { after_loop_id: rotationAfterLoopId },
      digest: null,
      summary: {
        last_run_at: now,
        loops_listed: loopStates.length,
        loops_with_orders: loopsWithOrders,
        loops_checked: loopsChecked,
        inspects,
        changes,
        budget_exhausted: budgetExhausted,
      },
      updatedAt: now,
      basis,
      idempotencyKey: `${actor}:${MOONSLEEP_WATCH_INPUT}:${now}`,
    });
  } catch (error) {
    errors.push(`rotation cursor ${errorMessage(error)}`);
  }
  return {
    ok: true,
    no_effect: true,
    policy_version: MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
    loops_listed: loopStates.length,
    discovery_truncated: discovery.truncated,
    loops_open: openLoops.length,
    loops_with_orders: loopsWithOrders,
    loops_checked: loopsChecked,
    inspects,
    inspect_budget_exhausted: budgetExhausted,
    rotation_after_loop_id: rotationAfterLoopId,
    changes,
    redrafts: redrafts.slice(0, MAX_EVENTS_ON_OUTPUT),
    input_events: events.slice(0, MAX_EVENTS_ON_OUTPUT),
    input_events_truncated: events.length > MAX_EVENTS_ON_OUTPUT,
    errors: errors.slice(0, 50),
  };
}
