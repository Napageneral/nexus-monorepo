import { stableDigestView } from "./operations-digest-poll.js";

/**
 * Cohort timing as the Customer Operations agent consumes it (Tyler 2026-09-17: the Supply Chain
 * agent's cohort table is the timing truth; never dig deeper). The table
 * (/api/customer-order-views/cohorts) carries every cohort's parcels, orders and timing groups
 * (850 KB on 2026-09-17); this projection keeps per cohort only its ship window, stage windows (the
 * cohort's own, the batch fallback the UI shows when supply stages are absent, and the supply
 * shipment's), colours, node and supply identity — never parcels, orders, timing groups or unit
 * counts, which move with every order and are read per order through focus=order. Keyed by cohort
 * id so a diff line names the cohort.
 */

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function asObjectOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A cohort window as one comparable string ("2026-09-30..2026-10-08"), null when undated. */
function windowText(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const parts = value.map((entry) => asString(entry) || "?");
  return parts.every((part) => part === "?") ? null : parts.join("..");
}

/** Sorted, de-duplicated strings (colours, confidences) so list order never counts as a change. */
function sortedStrings(value: unknown): string[] {
  return [
    ...new Set(
      (Array.isArray(value) ? value : [])
        .map((entry) => asString(entry))
        .filter((entry) => entry.length > 0),
    ),
  ].toSorted((a, b) => a.localeCompare(b));
}

/**
 * One stage of a cohort, batch or supply shipment: its windows, one-sided dates, completion and
 * confidence — never its `missing` unit counts, sources, reviewers or review timestamps.
 */
function stageView(detail: Record<string, unknown>): Record<string, unknown> {
  return {
    window: windowText(detail.window),
    // The producer answers window: null for a one-sided date; earliest/latest still carry it.
    earliest: asString(detail.earliest) || null,
    latest: asString(detail.latest) || null,
    likely_window: windowText(detail.likely_window),
    observed_window: windowText(detail.observed_window),
    inferred_window: windowText(detail.inferred_window),
    complete: detail.complete === true,
    inferred_complete:
      typeof detail.inferred_complete === "boolean" ? detail.inferred_complete : null,
    completed_by: asString(detail.completed_by) || null,
    confidences: sortedStrings(detail.confidences),
  };
}

function stagesView(value: unknown): Record<string, unknown> {
  const stages: Record<string, unknown> = {};
  for (const [stage, raw] of Object.entries(asObject(value))) {
    const detail = asObjectOrNull(raw);
    if (detail) {
      stages[stage] = stageView(detail);
    }
  }
  return stages;
}

/**
 * The supply shipment a cohort waits on: identity, status, mode and its stage windows — never the
 * carrier tracking polls (last_polled_at moves every poll), revisions or update timestamps.
 */
function supplyView(value: unknown): Record<string, unknown> | null {
  const supply = asObjectOrNull(value);
  if (!supply) {
    return null;
  }
  return {
    shipment_id: asString(supply.shipment_id) || null,
    status: asString(supply.status) || null,
    mode: asString(supply.mode) || null,
    vessel: asString(supply.vessel) || null,
    voyage: asString(supply.voyage) || null,
    basis: asString(supply.basis) || null,
    conditional: supply.conditional === true,
    review_status: asString(supply.review_status) || null,
    stages: stagesView(supply.stages),
  };
}

export function cohortTimingView(payload: Record<string, unknown>): {
  node_policies: unknown;
  cohorts: Record<string, unknown>;
} {
  const cohorts: Record<string, unknown> = {};
  const entries = Array.isArray(payload.cohorts) ? payload.cohorts : [];
  for (const entry of entries) {
    const cohort = asObjectOrNull(entry);
    if (!cohort) {
      continue;
    }
    const id =
      asString(cohort.id) || `${asString(cohort.family) || "?"}|${asString(cohort.node_id) || "?"}`;
    cohorts[id] = {
      family: asString(cohort.family) || null,
      label: asString(cohort.label) || null,
      node_id: asString(cohort.node_id) || null,
      node_name: asString(cohort.node_name) || null,
      colors: sortedStrings(cohort.colors),
      ship_window: windowText(cohort.ship_window),
      supply: supplyView(cohort.supply),
      stages: stagesView(cohort.stages),
      batch_stages: stagesView(cohort.batch_stages),
    };
  }
  return {
    node_policies: stableDigestView(payload.node_policies ?? []),
    cohorts,
  };
}

/** The view each customer input digests: cohort timing has its own projection, the rest the stable payload. */
export function customerDigestView(input: string, payload: Record<string, unknown>): unknown {
  return input === "cohort_timing" ? cohortTimingView(payload) : stableDigestView(payload);
}
