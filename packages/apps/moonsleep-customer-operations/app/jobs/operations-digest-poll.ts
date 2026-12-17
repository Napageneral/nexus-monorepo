import type { JobScriptContext } from "./runtime.js";
import type { OperationsLoopProfile } from "./operations-loops-contract.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import {
  ensureInputCursorFacetDefinition,
  readInputCursor,
  writeInputCursor,
  type OperationsInputsProfile,
} from "./operations-input-cursor.js";
import { loopActorEntityId } from "./operations-loops-contract.js";
import { ensureLoopBasis } from "./operations-loops.js";
import { asObject, asString } from "./operations-values.js";

/**
 * A digest poll over one inspect focus whose answer is a table (cohort timing, node counts): read,
 * strip the volatile fields, hash, compare with the input's cursor facet, and record an input event
 * with a bounded diff when it changed. One job definition per input; the focus is job config. Shared
 * by every operations agent: the agent brings its loop and inputs profiles, its inspect capability
 * and the change kinds its inputs registry names.
 */
export const DIGEST_POLL_CURSOR_METHODS = [
  "facets.attachments.create",
  "facets.attachments.get",
  "facets.attachments.revise",
  "facets.definitions.create",
  "facets.definitions.get",
  "graph.configurations.register",
] as const;

const VOLATILE_KEYS = new Set([
  "evidence_cutoff",
  "generated_at",
  "computed_at",
  "oldest_computed_at",
  "latest_computed_at",
  "age_seconds",
  "as_of",
  "read_at",
  "fetched_at",
  "references",
  "elapsed_ms",
  "now",
]);
/** Timestamps of the read itself (a projection refresh is not a change of what it projects). */
const VOLATILE_KEY_PATTERN =
  /(^|_)(computed|generated|refreshed|fetched|read|evaluated|built|projected|snapshot)_at$|_age_seconds$/u;
function isVolatileKey(key: string): boolean {
  return VOLATILE_KEYS.has(key) || VOLATILE_KEY_PATTERN.test(key);
}
const MAX_DIFF_LINES = 40;
const MAX_DIFF_VALUE_CHARS = 160;
const MAX_SUMMARY_LINES = 5;

function asObjectOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
/** The payload without timestamps and receipts that change on every read. */
export function stableDigestView(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stableDigestView(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !isVolatileKey(key))
        .map(([key, entry]) => [key, stableDigestView(entry)]),
    );
  }
  return value;
}

/** A value in a diff line: JSON, cut at MAX_DIFF_VALUE_CHARS so a whole added cohort is one short line. */
function diffValue(value: unknown): string {
  const text = JSON.stringify(value) ?? "∅";
  return text.length > MAX_DIFF_VALUE_CHARS
    ? `${text.slice(0, MAX_DIFF_VALUE_CHARS)}…(${text.length} chars)`
    : text;
}

/**
 * Leaf-level differences between two views, as "path: before → after" lines. Bounded in count
 * (MAX_DIFF_LINES, then one closing "… N more changes" line) and in text (each value cut at
 * MAX_DIFF_VALUE_CHARS), so a persisted diff and an event summary stay small whatever changed.
 */
export function diffDigestViews(before: unknown, after: unknown, path = "$"): string[] {
  const lines: string[] = [];
  let overflow = 0;
  const walk = (a: unknown, b: unknown, at: string): void => {
    const left = asObjectOrNull(a);
    const right = asObjectOrNull(b);
    if (left && right) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of [...keys].toSorted((x, y) => x.localeCompare(y))) {
        walk(left[key], right[key], `${at}.${key}`);
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const length = Math.max(a.length, b.length);
      for (let index = 0; index < length; index += 1) {
        walk(a[index], b[index], `${at}[${index}]`);
      }
      return;
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      if (lines.length >= MAX_DIFF_LINES) {
        overflow += 1;
        return;
      }
      lines.push(`${at}: ${diffValue(a)} → ${diffValue(b)}`);
    }
  };
  walk(before, after, path);
  if (overflow > 0) {
    lines.push(`… ${overflow} more change${overflow === 1 ? "" : "s"} not listed`);
  }
  return lines;
}

/** "3 fields changed", or "40+ fields changed" when the diff hit its line cap. */
function diffCountText(diff: readonly string[]): string {
  const capped = diff.at(-1)?.startsWith("… ") === true;
  const count = capped ? diff.length - 1 : diff.length;
  return `${count}${capped ? "+" : ""} field${count === 1 && !capped ? "" : "s"} changed`;
}

export type DigestPollKinds = Record<string, { first_seen: string; changed: string }>;

export type DigestPollDeps = {
  loops: OperationsLoopProfile;
  inputs: OperationsInputsProfile;
  /** The agent's inspect capability operation id (its one bounded read tool). */
  inspectOperationId: string;
  /** The closed change kinds per input name. */
  kinds: DigestPollKinds;
  /** The name of the actor parameter the inspect capability takes (customer: customer_entity_id). */
  inspectActorParam: string;
  /** The agent's label in errors. */
  agentLabel: string;
  /**
   * The view an input digests (default: the payload without its read timestamps). An agent supplies
   * a projection when the table carries more than it consumes (the cohort table's parcels and
   * orders), so only what it consumes counts as a change.
   */
  digestView?: (input: string, payload: Record<string, unknown>) => unknown;
};

export async function executeDigestPoll(
  ctx: JobScriptContext,
  deps: DigestPollDeps,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const actor = loopActorEntityId(config);
  const input = asString(config.input);
  const focus = asString(config.focus);
  const source = asString(config.source) || input;
  if (!actor || !input || !focus) {
    throw Object.assign(
      new Error("digest poll requires loop_actor_entity_id, input and focus in job configuration"),
      { retryable: false },
    );
  }
  const invoke = ctx.invoke;
  const now = ctx.now.getTime();
  const basis = await ensureLoopBasis(invoke, deps.loops, actor);
  await ensureInputCursorFacetDefinition(invoke, deps.inputs, basis);
  const kinds = deps.kinds[input];
  if (!kinds) {
    throw Object.assign(new Error(`${deps.agentLabel} digest poll: unknown input ${input}`), {
      retryable: false,
    });
  }
  const cursor = await readInputCursor(invoke, deps.inputs, actor, input);
  const answer = asObject(
    await invoke(deps.inspectOperationId, {
      focus,
      [deps.inspectActorParam]: actor,
    }),
  );
  if (asString(answer.status) !== "ok") {
    return {
      ok: true,
      no_effect: true,
      input,
      focus,
      status: asString(answer.status) || "unavailable",
      reason: asString(answer.reason) || null,
      changed: false,
      input_events: [],
    };
  }
  const payload = asObject(answer.payload ?? answer);
  const view = deps.digestView ? deps.digestView(input, payload) : stableDigestView(payload);
  const digest = canonicalJsonSha256(view);
  const previousDigest = cursor?.digest ?? null;
  const previousView = cursor?.summary.view ?? null;
  const changed = previousDigest !== digest;
  const events: Array<Record<string, unknown>> = [];
  if (changed) {
    const diff = previousView ? diffDigestViews(previousView, view) : [];
    events.push({
      source,
      change: previousDigest ? kinds.changed : kinds.first_seen,
      at: now,
      loop_id: null,
      order_reference: null,
      summary: previousDigest
        ? `${input}: ${diffCountText(diff)}; ${diff.slice(0, MAX_SUMMARY_LINES).join("; ")}`
        : `${input}: first digest ${digest.slice(0, 12)}`,
      wake: false,
    });
    await writeInputCursor(invoke, deps.inputs, actor, input, {
      previous: cursor,
      cursor: { focus, last_change_at: now },
      digest,
      summary: { view, diff, last_run_at: now },
      updatedAt: now,
      basis,
      // Scoped to the transition (previous revision → this digest): A → B → A must not replay A.
      idempotencyKey: `${actor}:${input}:${cursor?.revision ?? 0}:${digest.slice(0, 16)}`,
    });
  }
  return {
    ok: true,
    no_effect: true,
    policy_version: deps.inputs.policyVersion,
    input,
    focus,
    status: "ok",
    digest,
    changed,
    input_events: events,
  };
}
