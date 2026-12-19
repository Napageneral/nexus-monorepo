import { isIdempotencyPayloadMismatch, type JobScriptContext } from "./runtime.js";
import { asInteger, asString, nonRetryable } from "./mail-evidence.js";

type Cursor = { timestamp: number; receivedAt: number; id: string };
type JobRun = { id?: unknown; status?: unknown };

export function readScanCursor(input: Record<string, unknown>): Cursor | null {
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
  return cursorFieldsPresent === 3
    ? { timestamp: cursorTimestamp, receivedAt: cursorReceivedAt, id: cursorId }
    : null;
}

export function scanWindow(input: { pageSize: number; scanOffset: number; scanCursor: Cursor | null }) {
  const cursor = input.scanCursor;
  if (!cursor) {
    return { limit: input.pageSize, offset: input.scanOffset };
  }
  return {
    limit: input.pageSize,
    offset: 0,
    before_timestamp: cursor.timestamp,
    before_received_at: cursor.receivedAt,
    before_id: cursor.id,
  };
}

export function advanceCursor(
  previous: Cursor | null,
  record: { timestamp?: unknown; received_at?: unknown; id?: unknown },
): Cursor | null {
  const timestamp = asInteger(record.timestamp, Number.NaN);
  const receivedAt = asInteger(record.received_at, Number.NaN);
  const id = asString(record.id);
  return Number.isFinite(timestamp) && Number.isFinite(receivedAt) && id
    ? { timestamp, receivedAt, id }
    : previous;
}

export async function activeRunCount(
  ctx: JobScriptContext,
  jobId: string,
): Promise<number> {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke<{ runs?: JobRun[] }>("jobs.runs.list", {
        job_definition_id: jobId,
        status,
        limit: 1_000,
      });
      return Array.isArray(result.runs) ? result.runs.length : 0;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

export async function scheduleContinuation(params: {
  ctx: JobScriptContext;
  input: {
    continueAutomatically: boolean;
    step: number;
    continuationDelayMs: number;
    runToken: string;
    pageSize: number;
    maxOutstanding: number;
  };
  nextScanOffset: number;
  nextScanCursor: Cursor | null;
  remainingEnqueueBudget: number;
  target: { classifier_job_id: string } | { projector_job_id: string };
  trigger: string;
  label: string;
  controllerIdempotencyKey: (runToken: string, step: number) => string;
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
      trigger_source: params.trigger,
      input: {
        run_token: params.input.runToken,
        ...params.target,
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
      idempotency_key: params.controllerIdempotencyKey(params.input.runToken, nextStep),
    });
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    // The pass's next step is already admitted, typically by an earlier attempt of this step that
    // queued it before it was interrupted. That step carries the pass on; this one yields to it.
    params.ctx.log.warn(
      `MoonSleep ${params.label} backfill step=${params.input.step}: step ${nextStep} is already admitted; yielding to it`,
    );
    return { runId: null, availableAt: null, alreadyAdmitted: true };
  }
  return { runId: asString(invoked.run?.id) || null, availableAt, alreadyAdmitted: false };
}
