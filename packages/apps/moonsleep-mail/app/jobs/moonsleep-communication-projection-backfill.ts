import { mailHandler, isIdempotencyPayloadMismatch, type JobScriptContext } from "./runtime.js";
import { asBoolean, asObject, asString, boundedInteger, nonRetryable, sha256 } from "./mail-evidence.js";
import {
  activeRunCount,
  advanceCursor,
  readScanCursor,
  scanWindow,
  scheduleContinuation,
} from "./backfill-scan.js";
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

function parseInput(ctx: JobScriptContext): ProjectionBackfillInput {
  const input = asObject(ctx.input);
  function bound(label: string, fallback: number, minimum: number, maximum: number) {
    return boundedInteger({ value: input[label], fallback, minimum, maximum, label });
  }
  const config = asObject(ctx.job.config);
  const runToken = asString(input.run_token);
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(runToken)) {
    throw nonRetryable("run_token must be a stable 1-128 character operator token");
  }
  const projectorJobId = asString(input.projector_job_id) || asString(config.projector_job_id);
  if (!projectorJobId) {
    throw nonRetryable("projector_job_id is required in input or job configuration");
  }
  const scanCursor = readScanCursor(input);
  return {
    runToken,
    projectorJobId,
    scanOffset: bound("scan_offset", 0, 0, 100_000_000),
    scanCursor,
    step: bound("step", 0, 0, 1_000_000),
    pageSize: bound("page_size", 100, 1, MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_PAGE_SIZE),
    remainingEnqueueBudget: bound("remaining_enqueue_budget", 100, 1, MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_ENQUEUE_BUDGET),
    maxOutstanding: bound("max_outstanding", 4, 1, MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_MAX_OUTSTANDING),
    continuationDelayMs: bound("continuation_delay_ms", 2_000, 1_000, 300_000),
    continueAutomatically: asBoolean(input.continue_automatically, true),
  };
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

async function executeMoonSleepCommunicationProjectionBackfill(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = parseInput(ctx);
  const activeBefore = await activeRunCount(ctx, input.projectorJobId);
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
      ...scanWindow(input),
    });
    records = Array.isArray(listed.records) ? listed.records : [];
    for (const record of records) {
      if (capacity <= 0 || enqueued >= input.remainingEnqueueBudget) {
        break;
      }
      examined += 1;
      nextScanCursor = advanceCursor(nextScanCursor, record);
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
          target: { projector_job_id: input.projectorJobId },
          trigger: MOONSLEEP_COMMUNICATION_PROJECTION_BACKFILL_TRIGGER,
          label: "communication projection",
          controllerIdempotencyKey,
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
