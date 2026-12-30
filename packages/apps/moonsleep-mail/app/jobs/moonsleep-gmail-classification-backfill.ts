import {
  mailHandler,
  isIdempotencyPayloadMismatch,
  type DerivedRecordLookupRequest,
  type JobScriptContext,
} from "./runtime.js";
import { asBoolean, asObject, asString, boundedInteger, nonRetryable, sha256 } from "./mail-evidence.js";
import {
  activeRunCount,
  advanceCursor,
  readScanCursor,
  scanWindow,
  scheduleContinuation,
} from "./backfill-scan.js";
import {
  INTERNAL_MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_JOB_NAME,
  MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_ENQUEUE_BUDGET,
  MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_OUTSTANDING,
  MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_PAGE_SIZE,
  MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_TRIGGER,
} from "./moonsleep-gmail-classification-backfill-contract.js";
import {
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID,
  MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
} from "./moonsleep-gmail-classifier-contract.js";
import {
  isMoonSleepGmailDraftRecord,
  isMoonSleepGmailMessageSourceRecordId,
  moonSleepGmailClassifierAssertionIdentity,
} from "./moonsleep-gmail-classifier.js";

const LOOKUP_CONCURRENCY = 8;

type GmailRecord = {
  id?: unknown;
  platform?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  metadata?: unknown;
};

type GmailScanCursor = {
  timestamp: number;
  receivedAt: number;
  id: string;
};

type BackfillInput = {
  runToken: string;
  classifierJobId: string;
  scanOffset: number;
  scanCursor: GmailScanCursor | null;
  step: number;
  pageSize: number;
  remainingEnqueueBudget: number;
  maxOutstanding: number;
  continuationDelayMs: number;
  continueAutomatically: boolean;
};

type BackfillResult = {
  ok: true;
  run_token: string;
  step: number;
  classifier_job_id: string;
  producer_id: string;
  producer_version: string;
  scan_offset: number;
  next_scan_offset: number;
  next_scan_cursor: GmailScanCursor | null;
  records_examined: number;
  non_message_skipped: number;
  gmail_draft_skipped: number;
  canonical_duplicates_skipped: number;
  already_classified: number;
  already_admitted: number;
  enqueued: number;
  active_before: number;
  capacity_before: number;
  remaining_enqueue_budget: number;
  corpus_pass_complete: boolean;
  continuation_run_id: string | null;
  continuation_scheduled_for: string | null;
  continuation_already_admitted: boolean;
  reconciliation_required: true;
};

function parseInput(ctx: JobScriptContext): BackfillInput {
  const input = asObject(ctx.input);
  function bound(label: string, fallback: number, minimum: number, maximum: number) {
    return boundedInteger({ value: input[label], fallback, minimum, maximum, label });
  }
  const config = asObject(ctx.job.config);
  const runToken = asString(input.run_token);
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(runToken)) {
    throw nonRetryable("run_token must be a stable 1-128 character operator token");
  }
  const classifierJobId = asString(input.classifier_job_id) || asString(config.classifier_job_id);
  if (!classifierJobId) {
    throw nonRetryable("classifier_job_id is required in input or job configuration");
  }
  const scanCursor = readScanCursor(input);
  return {
    runToken,
    classifierJobId,
    scanOffset: bound("scan_offset", 0, 0, 100_000_000),
    scanCursor,
    step: bound("step", 0, 0, 1_000_000),
    pageSize: bound("page_size", 100, 1, MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_PAGE_SIZE),
    remainingEnqueueBudget: bound("remaining_enqueue_budget", 50, 1, MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_ENQUEUE_BUDGET),
    maxOutstanding: bound("max_outstanding", 2, 1, MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_MAX_OUTSTANDING),
    continuationDelayMs: bound("continuation_delay_ms", 5_000, 1_000, 300_000),
    continueAutomatically: asBoolean(input.continue_automatically, true),
  };
}

function classifierInput(sourceRecordId: string): Record<string, unknown> {
  return {
    event: {
      id: `gmail-classification-backfill:${sha256(sourceRecordId)}`,
      type: "record.ingested",
      properties: {
        platform: "gmail",
        record_id: sourceRecordId,
      },
    },
  };
}

function classifierIdempotencyKey(sourceRecordId: string): string {
  return `moonsleep:gmail-classifier:${MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION}:${sha256(sourceRecordId)}`;
}

async function canonicalMessageExists(ctx: JobScriptContext, canonicalId: string): Promise<boolean> {
  try {
    const read = await ctx.invoke<{ record?: GmailRecord }>("records.get", { id: canonicalId });
    return asString(read.record?.id) === canonicalId && asString(read.record?.platform) === "gmail";
  } catch (error) {
    // records.get deliberately fails for a missing record instead of returning
    // an empty payload. A missing canonical message means this mailbox
    // observation remains the only classifiable evidence; every other read
    // failure must still stop the controller so an outage cannot masquerade as
    // a negative lookup.
    if (error instanceof Error && error.message === "record not found") {
      return false;
    }
    throw error;
  }
}

async function checkRecord(
  ctx: JobScriptContext,
  record: GmailRecord,
  canonicalReads: Map<string, Promise<boolean>>,
): Promise<"non_message" | "draft" | "duplicate" | "classified" | DerivedRecordLookupRequest> {
  const sourceRecordId = asString(record.id);
  if (asString(record.platform) !== "gmail" || !isMoonSleepGmailMessageSourceRecordId(sourceRecordId)) {
    return "non_message";
  }
  if (isMoonSleepGmailDraftRecord(record)) {
    return "draft";
  }
  const messageId = asString(asObject(record.metadata).message_id);
  if (sourceRecordId.startsWith("gmail:message-observation:") && messageId) {
    const canonicalId = `gmail:message:${messageId}`;
    let exists = canonicalReads.get(canonicalId);
    if (!exists) {
      exists = canonicalMessageExists(ctx, canonicalId);
      canonicalReads.set(canonicalId, exists);
    }
    if (await exists) {
      return "duplicate";
    }
  }
  const classification = {
    source_record_id: sourceRecordId,
    producer_id: MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID,
    producer_version: MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
    assertion_id: moonSleepGmailClassifierAssertionIdentity(sourceRecordId),
  };
  return (await ctx.derivedRecords.lookup(classification)) ? "classified" : classification;
}

function controllerIdempotencyKey(runToken: string, step: number): string {
  return `moonsleep:gmail-classification-backfill:${MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION}:${sha256(runToken)}:${step}`;
}

async function executeMoonSleepGmailClassificationBackfill(
  ctx: JobScriptContext,
): Promise<BackfillResult> {
  const input = parseInput(ctx);
  const activeBefore = await activeRunCount(ctx, input.classifierJobId);
  let capacity = Math.max(0, input.maxOutstanding - activeBefore);
  let examined = 0;
  let nonMessageSkipped = 0;
  let gmailDraftSkipped = 0;
  let canonicalDuplicatesSkipped = 0;
  let alreadyClassified = 0;
  let alreadyAdmitted = 0;
  let enqueued = 0;
  let records: GmailRecord[] = [];
  let nextScanCursor = input.scanCursor;

  if (capacity > 0) {
    const listed = await ctx.invoke<{ records?: GmailRecord[] }>("records.list", {
      platform: "gmail",
      ...scanWindow(input),
    });
    records = Array.isArray(listed.records) ? listed.records : [];
    const canonicalReads = new Map<string, Promise<boolean>>();
    while (examined < records.length && capacity > 0 && enqueued < input.remainingEnqueueBudget) {
      // Even if every record needs admission, the whole wave fits before the scan must stop.
      const width = Math.min(LOOKUP_CONCURRENCY, capacity, input.remainingEnqueueBudget - enqueued);
      const wave = records.slice(examined, examined + width);
      const checks = await Promise.all(wave.map((record) => checkRecord(ctx, record, canonicalReads)));
      for (const classification of checks) {
        nextScanCursor = advanceCursor(nextScanCursor, records[examined]);
        examined += 1;
        switch (classification) {
          case "non_message":
            nonMessageSkipped += 1;
            continue;
          case "draft":
            gmailDraftSkipped += 1;
            continue;
          case "duplicate":
            canonicalDuplicatesSkipped += 1;
            continue;
          case "classified":
            alreadyClassified += 1;
            continue;
        }
        const sourceRecordId = classification.source_record_id;
        try {
          await ctx.invoke("jobs.invoke", {
            job_id: input.classifierJobId,
            trigger_source: MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_TRIGGER,
            input: classifierInput(sourceRecordId),
            max_attempts: 4,
            idempotency_key: classifierIdempotencyKey(sourceRecordId),
          });
        } catch (error) {
          if (!isIdempotencyPayloadMismatch(error)) {
            throw error;
          }
          // Another run already admitted this classifier run: an earlier attempt of this step, or
          // another pass over the same records. The classification is covered, whether it has landed
          // yet or not; the scan moves on and never waits on that run.
          if (await ctx.derivedRecords.lookup(classification)) {
            alreadyClassified += 1;
          } else {
            alreadyAdmitted += 1;
          }
          continue;
        }
        enqueued += 1;
        capacity -= 1;
      }
    }
  }

  const nextScanOffset = input.scanOffset + examined;
  const remainingEnqueueBudget = input.remainingEnqueueBudget - enqueued;
  const exhaustedReturnedPage = records.length > 0 && examined >= records.length;
  const corpusPassComplete =
    capacity > 0 &&
    (records.length === 0 || (exhaustedReturnedPage && records.length < input.pageSize));
  const shouldContinue = remainingEnqueueBudget > 0 && !corpusPassComplete;
  const continuation = shouldContinue
    ? await scheduleContinuation({
        ctx,
        input,
        target: { classifier_job_id: input.classifierJobId },
        trigger: MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_TRIGGER,
        label: "Gmail classification",
        controllerIdempotencyKey,
        nextScanOffset,
        nextScanCursor,
        remainingEnqueueBudget,
      })
    : { runId: null, availableAt: null, alreadyAdmitted: false };

  ctx.log.info(
    `MoonSleep Gmail classification backfill step=${input.step} offset=${input.scanOffset} examined=${examined} enqueued=${enqueued} already_admitted=${alreadyAdmitted} active=${activeBefore}`,
  );
  return {
    ok: true,
    run_token: input.runToken,
    step: input.step,
    classifier_job_id: input.classifierJobId,
    producer_id: MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID,
    producer_version: MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION,
    scan_offset: input.scanOffset,
    next_scan_offset: nextScanOffset,
    next_scan_cursor: nextScanCursor,
    records_examined: examined,
    non_message_skipped: nonMessageSkipped,
    gmail_draft_skipped: gmailDraftSkipped,
    canonical_duplicates_skipped: canonicalDuplicatesSkipped,
    already_classified: alreadyClassified,
    already_admitted: alreadyAdmitted,
    enqueued,
    active_before: activeBefore,
    capacity_before: Math.max(0, input.maxOutstanding - activeBefore),
    remaining_enqueue_budget: remainingEnqueueBudget,
    corpus_pass_complete: corpusPassComplete,
    continuation_run_id: continuation.runId,
    continuation_scheduled_for: continuation.availableAt,
    continuation_already_admitted: continuation.alreadyAdmitted,
    reconciliation_required: true,
  };
}

export default mailHandler(
  INTERNAL_MOONSLEEP_GMAIL_CLASSIFICATION_BACKFILL_JOB_NAME,
  executeMoonSleepGmailClassificationBackfill,
);
