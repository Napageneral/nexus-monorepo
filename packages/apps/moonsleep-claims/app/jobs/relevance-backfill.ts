import type { JobScriptContext } from "./context.js";
import { isIdempotencyPayloadMismatch } from "./admission.js";
import { sha256 } from "./mail-evidence.js";
import {
  moonSleepClaimsLogicalEmail,
  type MoonSleepClaimsLogicalEmail,
} from "./logical-email.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_ENQUEUE_BUDGET,
  MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_OUTSTANDING,
  MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_PAGE_SIZE,
  MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_TRIGGER,
} from "./relevance-backfill-contract.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
} from "./relevance-classifier-contract.js";
import { moonSleepClaimsRelevanceAssertionIdentity } from "./relevance-classifier.js";
import {
  moonSleepClaimsSourceAdmission,
  normalizeMoonSleepClaimsPartnerDomains,
  normalizeMoonSleepClaimsReferenceSet,
  type MoonSleepClaimsSourceAdmission,
  type MoonSleepClaimsSourceScope,
} from "./source-scope.js";
import {
  isMoonSleepGmailDraftRecord,
  isMoonSleepGmailMessageSourceRecordId,
} from "./gmail-message.js";

type GmailRecord = {
  id?: unknown;
  platform?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  metadata?: unknown;
};

type JobRun = { id?: unknown; status?: unknown };

type ScanCursor = {
  timestamp: number;
  receivedAt: number;
  id: string;
};

type BackfillInput = {
  runToken: string;
  classifierJobId: string;
  scanCursor: ScanCursor | null;
  step: number;
  pageSize: number;
  remainingEnqueueBudget: number;
  maxOutstanding: number;
  continuationDelayMs: number;
  continueAutomatically: boolean;
  minimumTimestampMs: number;
  scope: MoonSleepClaimsSourceScope;
};

type BackfillResult = {
  ok: true;
  run_token: string;
  step: number;
  classifier_job_id: string;
  producer_id: string;
  producer_version: string;
  minimum_timestamp_ms: number;
  next_scan_cursor: ScanCursor | null;
  records_examined: number;
  non_message_skipped: number;
  gmail_draft_skipped: number;
  older_than_cutoff_skipped: number;
  outside_claims_scope_skipped: number;
  partner_sender_domain_matched: number;
  explicit_thread_matched: number;
  explicit_source_record_matched: number;
  already_classified: number;
  already_admitted: number;
  logical_duplicates_skipped: number;
  enqueued: number;
  active_before: number;
  capacity_before: number;
  remaining_enqueue_budget: number;
  corpus_pass_complete: boolean;
  continuation_run_id: string | null;
  continuation_scheduled_for: string | null;
  continuation_already_admitted: boolean;
  latest_admitted_source_record_id: string | null;
  reconciliation_required: true;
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

function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

function parseInput(ctx: JobScriptContext): BackfillInput {
  const input = asObject(ctx.input);
  const config = asObject(ctx.job.config);
  const runToken = asString(input.run_token);
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(runToken)) {
    throw nonRetryable("run_token must be a stable 1-128 character operator token");
  }
  const classifierJobId = asString(input.classifier_job_id) || asString(config.classifier_job_id);
  if (!classifierJobId) {
    throw nonRetryable("classifier_job_id is required in input or job configuration");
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
  let scope: MoonSleepClaimsSourceScope;
  try {
    scope = {
      partnerSenderDomains: normalizeMoonSleepClaimsPartnerDomains(
        input.partner_sender_domains ?? config.partner_sender_domains,
      ),
      includedThreadIds: normalizeMoonSleepClaimsReferenceSet(
        input.included_thread_ids ?? config.included_thread_ids,
        "included_thread_ids",
      ),
      includedSourceRecordIds: normalizeMoonSleepClaimsReferenceSet(
        input.included_source_record_ids ?? config.included_source_record_ids,
        "included_source_record_ids",
      ),
    };
  } catch (error) {
    throw nonRetryable(error instanceof Error ? error.message : "invalid Claims source scope");
  }
  return {
    runToken,
    classifierJobId,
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
      fallback: 1_000,
      minimum: 1,
      maximum: MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_PAGE_SIZE,
      label: "page_size",
    }),
    remainingEnqueueBudget: boundedInteger({
      value: input.remaining_enqueue_budget,
      fallback: 100_000,
      minimum: 1,
      maximum: MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_ENQUEUE_BUDGET,
      label: "remaining_enqueue_budget",
    }),
    maxOutstanding: boundedInteger({
      value: input.max_outstanding,
      fallback: 64,
      minimum: 1,
      maximum: MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_MAX_OUTSTANDING,
      label: "max_outstanding",
    }),
    continuationDelayMs: boundedInteger({
      value: input.continuation_delay_ms,
      fallback: 1_000,
      minimum: 250,
      maximum: 300_000,
      label: "continuation_delay_ms",
    }),
    continueAutomatically: asBoolean(input.continue_automatically, true),
    minimumTimestampMs: boundedInteger({
      value: input.minimum_timestamp_ms,
      fallback: 0,
      minimum: 0,
      maximum: 9_007_199_254_740_991,
      label: "minimum_timestamp_ms",
    }),
    scope,
  };
}

async function activeClassifierRunCount(
  ctx: JobScriptContext,
  classifierJobId: string,
): Promise<number> {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke<{ runs?: JobRun[] }>("jobs.runs.list", {
        job_definition_id: classifierJobId,
        status,
        limit: 1_000,
      });
      return Array.isArray(result.runs) ? result.runs.length : 0;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

function classifierInput(
  admission: MoonSleepClaimsSourceAdmission,
  logicalEmail: MoonSleepClaimsLogicalEmail,
): Record<string, unknown> {
  return {
    event: {
      id: `claims-relevance-backfill:${sha256(admission.source_record_id)}`,
      type: "record.ingested",
      properties: { platform: "gmail", record_id: admission.source_record_id },
    },
    claims_admission: admission,
    logical_email: logicalEmail,
  };
}

/**
 * Whether the classifier run holding a logical email's key read this copy's evidence, or `null`
 * when the holder cannot be read. Only the mailbox + Gmail message identity leaves the evidence out
 * of the key, so only there can two copies that disagree share it. The holder is the run whose
 * acceptance receipt carries the key, never another run that happens to name the same email.
 */
async function admittedEvidenceMatches(params: {
  ctx: JobScriptContext;
  classifierJobId: string;
  idempotencyKey: string;
  logicalEmail: MoonSleepClaimsLogicalEmail;
}): Promise<boolean | null> {
  const listed = await params.ctx.invoke<{ runs?: Array<{ input_json?: unknown }> }>(
    "jobs.runs.list",
    { job_definition_id: params.classifierJobId, idempotency_key: params.idempotencyKey, limit: 2 },
  );
  const runs = Array.isArray(listed.runs) ? listed.runs : [];
  if (runs.length !== 1) {
    return null;
  }
  let admitted: Record<string, unknown>;
  try {
    admitted = asObject(asObject(JSON.parse(asString(runs[0]?.input_json))).logical_email);
  } catch {
    return null;
  }
  if (asString(admitted.logical_email_id) !== params.logicalEmail.logical_email_id) {
    return null;
  }
  return asString(admitted.evidence_sha256) === params.logicalEmail.evidence_sha256;
}

function classifierIdempotencyKey(logicalEmailId: string): string {
  return `moonsleep:claims-relevance:${MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION}:${sha256(logicalEmailId)}`;
}

function controllerIdempotencyKey(runToken: string, step: number): string {
  return `moonsleep:claims-relevance-backfill:${MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION}:${sha256(runToken)}:${step}`;
}

async function scheduleContinuation(params: {
  ctx: JobScriptContext;
  input: BackfillInput;
  nextScanCursor: ScanCursor | null;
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
      trigger_source: MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_TRIGGER,
      input: {
        run_token: params.input.runToken,
        classifier_job_id: params.input.classifierJobId,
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
        minimum_timestamp_ms: params.input.minimumTimestampMs,
        partner_sender_domains: [...params.input.scope.partnerSenderDomains],
        included_thread_ids: [...params.input.scope.includedThreadIds],
        included_source_record_ids: [...params.input.scope.includedSourceRecordIds],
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
      `MoonSleep Claims relevance backfill step=${params.input.step}: step ${nextStep} is already admitted; yielding to it`,
    );
    return { runId: null, availableAt: null, alreadyAdmitted: true };
  }
  return { runId: asString(invoked.run?.id) || null, availableAt, alreadyAdmitted: false };
}

export async function executeMoonSleepClaimsRelevanceBackfill(
  ctx: JobScriptContext,
): Promise<BackfillResult> {
  const input = parseInput(ctx);
  const activeBefore = await activeClassifierRunCount(ctx, input.classifierJobId);
  let capacity = Math.max(0, input.maxOutstanding - activeBefore);
  let examined = 0;
  let nonMessageSkipped = 0;
  let gmailDraftSkipped = 0;
  let olderThanCutoffSkipped = 0;
  let outsideClaimsScopeSkipped = 0;
  let partnerSenderDomainMatched = 0;
  let explicitThreadMatched = 0;
  let explicitSourceRecordMatched = 0;
  let alreadyClassified = 0;
  let alreadyAdmitted = 0;
  let logicalDuplicatesSkipped = 0;
  let enqueued = 0;
  let records: GmailRecord[] = [];
  let nextScanCursor = input.scanCursor;
  let cutoffReached = false;
  let latestAdmittedSourceRecordId: string | null = null;
  const seenLogicalEmails = new Map<string, string>();

  if (capacity > 0) {
    const listed = await ctx.invoke<{ records?: GmailRecord[] }>("records.list", {
      platform: "gmail",
      limit: input.pageSize,
      offset: 0,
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
      const sourceRecordId = asString(record.id);
      if (Number.isFinite(recordTimestamp) && Number.isFinite(recordReceivedAt) && sourceRecordId) {
        nextScanCursor = {
          timestamp: recordTimestamp,
          receivedAt: recordReceivedAt,
          id: sourceRecordId,
        };
      }
      if (Number.isFinite(recordTimestamp) && recordTimestamp < input.minimumTimestampMs) {
        olderThanCutoffSkipped += 1;
        cutoffReached = true;
        break;
      }
      if (!sourceRecordId || asString(record.platform) !== "gmail") {
        nonMessageSkipped += 1;
        continue;
      }
      if (!isMoonSleepGmailMessageSourceRecordId(sourceRecordId)) {
        nonMessageSkipped += 1;
        continue;
      }
      if (isMoonSleepGmailDraftRecord(record)) {
        gmailDraftSkipped += 1;
        continue;
      }
      const admission = moonSleepClaimsSourceAdmission(record, input.scope);
      if (!admission) {
        outsideClaimsScopeSkipped += 1;
        continue;
      }
      latestAdmittedSourceRecordId ||= sourceRecordId;
      let logicalEmail: MoonSleepClaimsLogicalEmail;
      try {
        logicalEmail = moonSleepClaimsLogicalEmail(record);
      } catch (error) {
        throw nonRetryable(
          error instanceof Error ? error.message : "Claims logical email identity is invalid",
        );
      }
      const priorEvidence = seenLogicalEmails.get(logicalEmail.logical_email_id);
      if (priorEvidence !== undefined) {
        if (priorEvidence !== logicalEmail.evidence_sha256) {
          throw nonRetryable("one mailbox Gmail message has conflicting source evidence");
        }
        logicalDuplicatesSkipped += 1;
        continue;
      }
      seenLogicalEmails.set(logicalEmail.logical_email_id, logicalEmail.evidence_sha256);
      if (admission.admission_basis === "partner_sender_domain") {
        partnerSenderDomainMatched += 1;
      } else if (admission.admission_basis === "explicit_thread") {
        explicitThreadMatched += 1;
      } else {
        explicitSourceRecordMatched += 1;
      }
      const relevance = {
        source_record_id: sourceRecordId,
        producer_id: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
        producer_version: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
        assertion_id: moonSleepClaimsRelevanceAssertionIdentity(logicalEmail.logical_email_id),
      };
      if (await ctx.derivedRecords.lookup(relevance)) {
        alreadyClassified += 1;
        continue;
      }
      const childKey = classifierIdempotencyKey(logicalEmail.logical_email_id);
      try {
        await ctx.invoke("jobs.invoke", {
          job_id: input.classifierJobId,
          trigger_source: MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_TRIGGER,
          input: classifierInput(admission, logicalEmail),
          max_attempts: 4,
          idempotency_key: childKey,
        });
      } catch (error) {
        if (!isIdempotencyPayloadMismatch(error)) {
          throw error;
        }
        // Another run already admitted this logical email's classifier run: an earlier attempt of
        // this step, another pass, or another copy of the same message (the key names the logical
        // email, not the copy). The classification is covered, whether it has landed yet or not;
        // the scan moves on and never waits on that run.
        if (await ctx.derivedRecords.lookup(relevance)) {
          alreadyClassified += 1;
          continue;
        }
        if (logicalEmail.identity_basis === "mailbox_gmail_message") {
          // Covered only if the holder read this copy's evidence: two copies that disagree are the
          // conflict a single page refuses above, wherever the page boundary falls.
          const sameEvidence = await admittedEvidenceMatches({
            ctx,
            classifierJobId: input.classifierJobId,
            idempotencyKey: childKey,
            logicalEmail,
          });
          if (sameEvidence === false) {
            throw nonRetryable("one mailbox Gmail message has conflicting source evidence");
          }
          if (sameEvidence === null) {
            throw error;
          }
        }
        alreadyAdmitted += 1;
        continue;
      }
      enqueued += 1;
      capacity -= 1;
    }
  }

  const remainingEnqueueBudget = input.remainingEnqueueBudget - enqueued;
  const exhaustedReturnedPage = records.length > 0 && examined >= records.length;
  const corpusPassComplete =
    cutoffReached ||
    (capacity > 0 &&
      (records.length === 0 || (exhaustedReturnedPage && records.length < input.pageSize)));
  const shouldContinue = remainingEnqueueBudget > 0 && !corpusPassComplete;
  const continuation = shouldContinue
    ? await scheduleContinuation({
        ctx,
        input,
        nextScanCursor,
        remainingEnqueueBudget,
      })
    : { runId: null, availableAt: null, alreadyAdmitted: false };

  ctx.log.info(
    `MoonSleep Claims relevance backfill step=${input.step} examined=${examined} enqueued=${enqueued} already_admitted=${alreadyAdmitted} active=${activeBefore}`,
  );
  return {
    ok: true,
    run_token: input.runToken,
    step: input.step,
    classifier_job_id: input.classifierJobId,
    producer_id: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
    producer_version: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
    minimum_timestamp_ms: input.minimumTimestampMs,
    next_scan_cursor: nextScanCursor,
    records_examined: examined,
    non_message_skipped: nonMessageSkipped,
    gmail_draft_skipped: gmailDraftSkipped,
    older_than_cutoff_skipped: olderThanCutoffSkipped,
    outside_claims_scope_skipped: outsideClaimsScopeSkipped,
    partner_sender_domain_matched: partnerSenderDomainMatched,
    explicit_thread_matched: explicitThreadMatched,
    explicit_source_record_matched: explicitSourceRecordMatched,
    already_classified: alreadyClassified,
    already_admitted: alreadyAdmitted,
    logical_duplicates_skipped: logicalDuplicatesSkipped,
    enqueued,
    active_before: activeBefore,
    capacity_before: Math.max(0, input.maxOutstanding - activeBefore),
    remaining_enqueue_budget: remainingEnqueueBudget,
    corpus_pass_complete: corpusPassComplete,
    continuation_run_id: continuation.runId,
    continuation_scheduled_for: continuation.availableAt,
    continuation_already_admitted: continuation.alreadyAdmitted,
    latest_admitted_source_record_id: latestAdmittedSourceRecordId,
    reconciliation_required: true,
  };
}

export default executeMoonSleepClaimsRelevanceBackfill;
