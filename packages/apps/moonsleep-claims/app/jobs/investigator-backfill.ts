import type { JobScriptContext } from "./context.js";
import { isIdempotencyPayloadMismatch } from "./admission.js";
import { sha256 } from "./mail-evidence.js";
import {
  MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_MAX_OUTSTANDING,
  MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_MAX_PAGE_SIZE,
  MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_TRIGGER,
} from "./investigator-backfill-contract.js";
import {
  MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION,
  MOONSLEEP_CLAIMS_INVESTIGATOR_TRIGGER,
} from "./investigator-contract.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
} from "./relevance-classifier-contract.js";

type RuntimeRecord = {
  id?: unknown;
  platform?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  payload?: unknown;
};

type ScanCursor = { timestamp: number; receivedAt: number; id: string };

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

function boundedInteger(params: {
  value: unknown;
  fallback: number;
  minimum: number;
  maximum: number;
  label: string;
}): number {
  const value = asInteger(params.value, params.fallback);
  if (value < params.minimum || value > params.maximum) {
    throw nonRetryable(`${params.label} must be between ${params.minimum} and ${params.maximum}`);
  }
  return value;
}

async function activeInvestigatorRuns(ctx: JobScriptContext, investigatorJobId: string) {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke<{ runs?: unknown[] }>("jobs.runs.list", {
        job_definition_id: investigatorJobId,
        status,
        limit: 1_000,
      });
      return Array.isArray(result.runs) ? result.runs.length : 0;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

function investigatorInput(classifierRecordId: string): Record<string, unknown> {
  return {
    event: {
      id: `claims-relevance:${sha256(classifierRecordId)}`,
      type: "record.ingested",
      properties: { platform: "nex-derived", record_id: classifierRecordId },
    },
  };
}

function investigatorIdempotencyKey(classifierRecordId: string): string {
  return `moonsleep:claims-investigator:${MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION}:${sha256(classifierRecordId)}`;
}

function controllerIdempotencyKey(runToken: string, step: number): string {
  return `moonsleep:claims-investigator-backfill:${MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION}:${sha256(runToken)}:${step}`;
}

export async function executeMoonSleepClaimsInvestigatorBackfill(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const config = asObject(ctx.job.config);
  const runToken = asString(input.run_token);
  const investigatorJobId =
    asString(input.investigator_job_id) || asString(config.investigator_job_id);
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(runToken)) {
    throw nonRetryable("run_token must be a stable 1-128 character operator token");
  }
  if (!investigatorJobId) {
    throw nonRetryable("investigator_job_id is required");
  }
  const step = boundedInteger({
    value: input.step,
    fallback: 0,
    minimum: 0,
    maximum: 1_000_000,
    label: "step",
  });
  const pageSize = boundedInteger({
    value: input.page_size,
    fallback: 1_000,
    minimum: 1,
    maximum: MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_MAX_PAGE_SIZE,
    label: "page_size",
  });
  const maxOutstanding = boundedInteger({
    value: input.max_outstanding,
    fallback: 1,
    minimum: 1,
    maximum: MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_MAX_OUTSTANDING,
    label: "max_outstanding",
  });
  const remainingBudget = boundedInteger({
    value: input.remaining_enqueue_budget,
    fallback: 100_000,
    minimum: 1,
    maximum: 100_000,
    label: "remaining_enqueue_budget",
  });
  const cursorFields = {
    timestamp: asInteger(input.scan_before_timestamp, Number.NaN),
    receivedAt: asInteger(input.scan_before_received_at, Number.NaN),
    id: asString(input.scan_before_id),
  };
  const cursorCount = [
    Number.isFinite(cursorFields.timestamp),
    Number.isFinite(cursorFields.receivedAt),
    Boolean(cursorFields.id),
  ].filter(Boolean).length;
  if (cursorCount !== 0 && cursorCount !== 3) {
    throw nonRetryable("scan cursor requires timestamp, received_at, and id");
  }
  const cursor: ScanCursor | null = cursorCount === 3 ? cursorFields : null;
  const activeBefore = await activeInvestigatorRuns(ctx, investigatorJobId);
  let capacity = Math.max(0, maxOutstanding - activeBefore);
  let nextCursor = cursor;
  let examined = 0;
  let unrelated = 0;
  let negative = 0;
  let alreadyAdmitted = 0;
  let enqueued = 0;
  let records: RuntimeRecord[] = [];

  if (capacity > 0) {
    const listed = await ctx.invoke<{ records?: RuntimeRecord[] }>("records.list", {
      platform: "nex-derived",
      limit: pageSize,
      offset: 0,
      ...(cursor
        ? {
            before_timestamp: cursor.timestamp,
            before_received_at: cursor.receivedAt,
            before_id: cursor.id,
          }
        : {}),
    });
    records = Array.isArray(listed.records) ? listed.records : [];
    for (const record of records) {
      if (capacity <= 0 || enqueued >= remainingBudget) {
        break;
      }
      examined += 1;
      const recordId = asString(record.id);
      const timestamp = asInteger(record.timestamp, Number.NaN);
      const receivedAt = asInteger(record.received_at, Number.NaN);
      if (recordId && Number.isFinite(timestamp) && Number.isFinite(receivedAt)) {
        nextCursor = { timestamp, receivedAt, id: recordId };
      }
      const payload = asObject(record.payload);
      const derivation = asObject(payload.derivation);
      const assertion = asObject(payload.assertion);
      if (
        asString(record.platform) !== "nex-derived" ||
        asString(derivation.producer_id) !== MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID ||
        asString(derivation.producer_version) !== MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION ||
        !recordId
      ) {
        unrelated += 1;
        continue;
      }
      if (assertion.deep_review_eligible !== true) {
        negative += 1;
        continue;
      }
      try {
        await ctx.invoke("jobs.invoke", {
          job_id: investigatorJobId,
          trigger_source: MOONSLEEP_CLAIMS_INVESTIGATOR_TRIGGER,
          input: investigatorInput(recordId),
          max_attempts: 4,
          idempotency_key: investigatorIdempotencyKey(recordId),
        });
      } catch (error) {
        if (!isIdempotencyPayloadMismatch(error)) {
          throw error;
        }
        // Another run already admitted this record's investigation: the relevance classifier
        // queues it under the same key, and so did any earlier attempt or pass. It is covered;
        // the scan moves on and never waits on that run.
        alreadyAdmitted += 1;
        continue;
      }
      enqueued += 1;
      capacity -= 1;
    }
  }

  const remainingEnqueueBudget = remainingBudget - enqueued;
  const exhaustedPage = records.length > 0 && examined >= records.length;
  const corpusPassComplete =
    capacity > 0 && (records.length === 0 || (exhaustedPage && records.length < pageSize));
  const shouldContinue = remainingEnqueueBudget > 0 && !corpusPassComplete;
  let continuationRunId: string | null = null;
  let continuationAlreadyAdmitted = false;
  if (shouldContinue) {
    const nextStep = step + 1;
    const availableAt = new Date(Date.now() + 1_000).toISOString();
    try {
      const continuation = await ctx.invoke<{ run?: { id?: unknown } }>("jobs.invoke", {
        job_id: ctx.job.id,
        trigger_source: MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_TRIGGER,
        input: {
          run_token: runToken,
          investigator_job_id: investigatorJobId,
          ...(nextCursor
            ? {
                scan_before_timestamp: nextCursor.timestamp,
                scan_before_received_at: nextCursor.receivedAt,
                scan_before_id: nextCursor.id,
              }
            : {}),
          step: nextStep,
          page_size: pageSize,
          max_outstanding: maxOutstanding,
          remaining_enqueue_budget: remainingEnqueueBudget,
        },
        available_at: availableAt,
        max_attempts: 4,
        idempotency_key: controllerIdempotencyKey(runToken, nextStep),
      });
      continuationRunId = asString(continuation.run?.id) || null;
    } catch (error) {
      if (!isIdempotencyPayloadMismatch(error)) {
        throw error;
      }
      // The pass's next step is already admitted, typically by an earlier attempt of this step
      // that queued it before it was interrupted. That step carries the pass on; this one yields.
      ctx.log.warn(
        `MoonSleep Claims investigator backfill step=${step}: step ${nextStep} is already admitted; yielding to it`,
      );
      continuationAlreadyAdmitted = true;
    }
  }

  return {
    ok: true,
    run_token: runToken,
    step,
    investigator_job_id: investigatorJobId,
    records_examined: examined,
    unrelated_skipped: unrelated,
    negative_skipped: negative,
    already_admitted: alreadyAdmitted,
    enqueued,
    active_before: activeBefore,
    capacity_before: Math.max(0, maxOutstanding - activeBefore),
    remaining_enqueue_budget: remainingEnqueueBudget,
    next_scan_cursor: nextCursor,
    corpus_pass_complete: corpusPassComplete,
    continuation_run_id: continuationRunId,
    continuation_already_admitted: continuationAlreadyAdmitted,
    reconciliation_required: true,
  };
}

export default executeMoonSleepClaimsInvestigatorBackfill;
