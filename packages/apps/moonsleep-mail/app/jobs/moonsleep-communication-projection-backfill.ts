import { mailHandler, isIdempotencyPayloadMismatch, type JobScriptContext } from "./runtime.js";
import { sha256 } from "./mail-evidence.js";
import {
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_JOB_NAME,
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_ENQUEUE_BUDGET,
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_OUTSTANDING,
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_PAGE_SIZE,
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_TRIGGER,
} from "./moonsleep-communication-projection-backfill-contract.js";
import {
  MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_ID,
  MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
  MOONSLEEP_COMMUNICATION_PROJECTOR_TRIGGER,
} from "./moonsleep-communication-projector-contract.js";
import { moonSleepCommunicationProjectionAssertionIdentity } from "./moonsleep-communication-projector.js";
import {
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID,
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
} from "./moonsleep-gmail-classifier-contract.js";
import { isMoonSleepGmailMessageSourceRecordId } from "./moonsleep-gmail-classifier.js";

type RuntimeRecord = {
  id?: unknown;
  platform?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  payload?: unknown;
};
type JobRun = { id?: unknown; status?: unknown };

type ProjectionScanCursor = {
  timestamp: number;
  receivedAt: number;
  id: string;
};

type ProjectionBackfillInput = {
  runToken: string;
  projectorJobId: string;
  scanOffset: number;
  scanCursor: ProjectionScanCursor | null;
  step: number;
  pageSize: number;
  remainingEnqueueBudget: number;
  maxOutstanding: number;
  continuationDelayMs: number;
  continueAutomatically: boolean;
};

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

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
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

function parseInput(ctx: JobScriptContext): ProjectionBackfillInput {
  const input = asObject(ctx.input);
  const config = asObject(ctx.job.config);
  const runToken = asString(input.run_token);
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(runToken)) {
    throw nonRetryable("run_token must be a stable 1-128 character operator token");
  }
  const projectorJobId = asString(input.projector_job_id) || asString(config.projector_job_id);
  if (!projectorJobId) {
    throw nonRetryable("projector_job_id is required in input or job configuration");
  }
  const cursorTimestamp = asInteger(input.scan_before_timestamp, Number.NaN);
  const cursorReceivedAt = asInteger(input.scan_before_received_at, Number.NaN);
  const cursorId = asString(input.scan_before_id);
  const cursorFieldsPresent = [
    Number.isFinite(cursorTimestamp),
    Number.isFinite(cursorReceivedAt),
    Boolean(cursorId),
  ].filter(Boolean).length;
  if (cursorFieldsPresent !== 0 && cursorFieldsPresent !== 3) {
    throw nonRetryable(
      "scan cursor requires scan_before_timestamp, scan_before_received_at, and scan_before_id",
    );
  }
  return {
    runToken,
    projectorJobId,
    scanOffset: boundedInteger({
      value: input.scan_offset,
      fallback: 0,
      minimum: 0,
      maximum: 100_000_000,
      label: "scan_offset",
    }),
    scanCursor:
      cursorFieldsPresent === 3
        ? { timestamp: cursorTimestamp, receivedAt: cursorReceivedAt, id: cursorId }
        : null,
    step: boundedInteger({
      value: input.step,
      fallback: 0,
      minimum: 0,
      maximum: 1_000_000,
      label: "step",
    }),
    pageSize: boundedInteger({
      value: input.page_size,
      fallback: 100,
      minimum: 1,
      maximum: MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_PAGE_SIZE,
      label: "page_size",
    }),
    remainingEnqueueBudget: boundedInteger({
      value: input.remaining_enqueue_budget,
      fallback: 100,
      minimum: 1,
      maximum: MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_ENQUEUE_BUDGET,
      label: "remaining_enqueue_budget",
    }),
    maxOutstanding: boundedInteger({
      value: input.max_outstanding,
      fallback: 4,
      minimum: 1,
      maximum: MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_OUTSTANDING,
      label: "max_outstanding",
    }),
    continuationDelayMs: boundedInteger({
      value: input.continuation_delay_ms,
      fallback: 2_000,
      minimum: 1_000,
      maximum: 300_000,
      label: "continuation_delay_ms",
    }),
    continueAutomatically: asBoolean(input.continue_automatically, true),
  };
}

async function activeProjectorRunCount(
  ctx: JobScriptContext,
  projectorJobId: string,
): Promise<number> {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke<{ runs?: JobRun[] }>("jobs.runs.list", {
        job_definition_id: projectorJobId,
        status,
        limit: 1_000,
      });
      return Array.isArray(result.runs) ? result.runs.length : 0;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

function projectionInput(classifierRecordId: string): Record<string, unknown> {
  return {
    event: {
      id: `gmail-classification:${sha256(classifierRecordId)}`,
      type: "record.ingested",
      properties: { platform: "nex-derived", record_id: classifierRecordId },
    },
  };
}

function projectorIdempotencyKey(classifierRecordId: string): string {
  return `moonsleep:communication-projector:${MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION}:${sha256(classifierRecordId)}`;
}

function controllerIdempotencyKey(runToken: string, step: number): string {
  return `moonsleep:communication-projection-backfill:${MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION}:${sha256(runToken)}:${step}`;
}

async function scheduleContinuation(params: {
  ctx: JobScriptContext;
  input: ProjectionBackfillInput;
  nextScanOffset: number;
  nextScanCursor: ProjectionScanCursor | null;
  remainingEnqueueBudget: number;
}): Promise<{ runId: string | null; availableAt: string | null; alreadyAdmitted: boolean }> {
  if (!params.input.continueAutomatically || params.remainingEnqueueBudget <= 0) {
    return { runId: null, availableAt: null, alreadyAdmitted: false };
  }
  const nextStep = params.input.step + 1;
  const availableAt = new Date(Date.now() + params.input.continuationDelayMs).toISOString();
  let invoked: { run?: JobRun };
  try {
    invoked = await params.ctx.invoke<{ run?: JobRun }>("jobs.invoke", {
      job_id: params.ctx.job.id,
      trigger_source: MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_TRIGGER,
      input: {
        run_token: params.input.runToken,
        projector_job_id: params.input.projectorJobId,
        scan_offset: params.nextScanOffset,
        ...(params.nextScanCursor
          ? {
              scan_before_timestamp: params.nextScanCursor.timestamp,
              scan_before_received_at: params.nextScanCursor.receivedAt,
              scan_before_id: params.nextScanCursor.id,
            }
          : {}),
        step: nextStep,
        page_size: params.input.pageSize,
        remaining_enqueue_budget: params.remainingEnqueueBudget,
        max_outstanding: params.input.maxOutstanding,
        continuation_delay_ms: params.input.continuationDelayMs,
        continue_automatically: true,
      },
      available_at: availableAt,
      max_attempts: 4,
      idempotency_key: controllerIdempotencyKey(params.input.runToken, nextStep),
    });
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    // The pass's next step is already admitted, typically by an earlier attempt of this step that
    // queued it before it was interrupted. That step carries the pass on; this one yields to it.
    params.ctx.log.warn(
      `MoonSleep communication projection backfill step=${params.input.step}: step ${nextStep} is already admitted; yielding to it`,
    );
    return { runId: null, availableAt: null, alreadyAdmitted: true };
  }
  return { runId: asString(invoked.run?.id) || null, availableAt, alreadyAdmitted: false };
}

async function executeMoonSleepCommunicationProjectionBackfill(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = parseInput(ctx);
  const activeBefore = await activeProjectorRunCount(ctx, input.projectorJobId);
  let capacity = Math.max(0, input.maxOutstanding - activeBefore);
  let examined = 0;
  let unrelatedSkipped = 0;
  let alreadyProjected = 0;
  let alreadyAdmitted = 0;
  let enqueued = 0;
  let records: RuntimeRecord[] = [];
  let nextScanCursor = input.scanCursor;

  if (capacity > 0) {
    const listed = await ctx.invoke<{ records?: RuntimeRecord[] }>("records.list", {
      platform: "nex-derived",
      limit: input.pageSize,
      offset: input.scanCursor ? 0 : input.scanOffset,
      ...(input.scanCursor
        ? {
            before_timestamp: input.scanCursor.timestamp,
            before_received_at: input.scanCursor.receivedAt,
            before_id: input.scanCursor.id,
          }
        : {}),
    });
    records = Array.isArray(listed.records) ? listed.records : [];
    for (const record of records) {
      if (capacity <= 0 || enqueued >= input.remainingEnqueueBudget) {
        break;
      }
      examined += 1;
      const recordTimestamp = asInteger(record.timestamp, Number.NaN);
      const recordReceivedAt = asInteger(record.received_at, Number.NaN);
      const recordId = asString(record.id);
      if (Number.isFinite(recordTimestamp) && Number.isFinite(recordReceivedAt) && recordId) {
        nextScanCursor = {
          timestamp: recordTimestamp,
          receivedAt: recordReceivedAt,
          id: recordId,
        };
      }
      const classifierRecordId = asString(record.id);
      const derivation = asObject(asObject(record.payload).derivation);
      const sourceRecordId = asString(derivation.source_record_id);
      if (
        asString(record.platform) !== "nex-derived" ||
        asString(derivation.producer_id) !== MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID ||
        asString(derivation.producer_version) !== MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION ||
        !classifierRecordId ||
        !isMoonSleepGmailMessageSourceRecordId(sourceRecordId)
      ) {
        unrelatedSkipped += 1;
        continue;
      }
      const projection = {
        source_record_id: sourceRecordId,
        producer_id: MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_ID,
        producer_version: MOONSLEEP_COMMUNICATION_PROJECTOR_PRODUCER_VERSION,
        assertion_id: moonSleepCommunicationProjectionAssertionIdentity({
          sourceRecordId,
          classifierRecordId,
          correctionRecordIds: [],
        }),
      };
      if (await ctx.derivedRecords.lookup(projection)) {
        alreadyProjected += 1;
        continue;
      }
      try {
        await ctx.invoke("jobs.invoke", {
          job_id: input.projectorJobId,
          trigger_source: MOONSLEEP_COMMUNICATION_PROJECTOR_TRIGGER,
          input: projectionInput(classifierRecordId),
          max_attempts: 4,
          idempotency_key: projectorIdempotencyKey(classifierRecordId),
        });
      } catch (error) {
        if (!isIdempotencyPayloadMismatch(error)) {
          throw error;
        }
        // Another run already admitted this projector run: the classifier queues it under the same
        // key, and so did any earlier attempt of this step. The projection is covered, whether it
        // has landed yet or not; the scan moves on and never waits on that run.
        if (await ctx.derivedRecords.lookup(projection)) {
          alreadyProjected += 1;
        } else {
          alreadyAdmitted += 1;
        }
        continue;
      }
      enqueued += 1;
      capacity -= 1;
    }
  }

  const nextScanOffset = input.scanOffset + examined;
  const remainingEnqueueBudget = input.remainingEnqueueBudget - enqueued;
  const exhaustedReturnedPage = records.length > 0 && examined >= records.length;
  const corpusPassComplete =
    capacity > 0 &&
    (records.length === 0 || (exhaustedReturnedPage && records.length < input.pageSize));
  const continuation =
    remainingEnqueueBudget > 0 && !corpusPassComplete
      ? await scheduleContinuation({
          ctx,
          input,
          nextScanOffset,
          nextScanCursor,
          remainingEnqueueBudget,
        })
      : { runId: null, availableAt: null, alreadyAdmitted: false };

  ctx.log.info(
    `MoonSleep communication projection backfill step=${input.step} offset=${input.scanOffset} examined=${examined} enqueued=${enqueued} already_admitted=${alreadyAdmitted} active=${activeBefore}`,
  );
  return {
    ok: true,
    run_token: input.runToken,
    step: input.step,
    projector_job_id: input.projectorJobId,
    scan_offset: input.scanOffset,
    next_scan_offset: nextScanOffset,
    next_scan_cursor: nextScanCursor,
    records_examined: examined,
    unrelated_skipped: unrelatedSkipped,
    already_projected: alreadyProjected,
    already_admitted: alreadyAdmitted,
    enqueued,
    active_before: activeBefore,
    remaining_enqueue_budget: remainingEnqueueBudget,
    corpus_pass_complete: corpusPassComplete,
    continuation_run_id: continuation.runId,
    continuation_scheduled_for: continuation.availableAt,
    continuation_already_admitted: continuation.alreadyAdmitted,
    reconciliation_required: true,
  };
}

export default mailHandler(
  MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_JOB_NAME,
  executeMoonSleepCommunicationProjectionBackfill,
);
