import { isIdempotencyPayloadMismatch, type JobScriptContext } from "./runtime.js";
import { asObject, asString, nonRetryable } from "./mail-evidence.js";

export type ScanCursor = { timestamp: number; receivedAt: number; id: string };
type ScanRow = { record: Record<string, unknown>; cursor: ScanCursor };

function requireCursor(
  timestamp: unknown,
  receivedAt: unknown,
  id: unknown,
  message: string,
): ScanCursor {
  if (
    typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) ||
    typeof receivedAt !== "number" || !Number.isSafeInteger(receivedAt) ||
    typeof id !== "string" || !id || id !== id.trim()
  ) {
    throw nonRetryable(message);
  }
  return { timestamp, receivedAt, id };
}

export function readScanCursor(input: Record<string, unknown>): ScanCursor | null {
  const { scan_before_timestamp: timestamp, scan_before_received_at: receivedAt, scan_before_id: id } = input;
  if (timestamp === undefined && receivedAt === undefined && id === undefined) return null;
  return requireCursor(
    timestamp, receivedAt, id,
    "scan cursor requires scan_before_timestamp, scan_before_received_at, and scan_before_id",
  );
}

function advancesScan(next: ScanCursor, previous: ScanCursor): boolean {
  if (next.timestamp !== previous.timestamp) return next.timestamp < previous.timestamp;
  if (next.receivedAt !== previous.receivedAt) return next.receivedAt < previous.receivedAt;
  return next.id < previous.id;
}

export async function listBackfillRows(
  ctx: JobScriptContext,
  platform: "gmail" | "nex-derived",
  input: { pageSize: number; scanOffset: number; scanCursor: ScanCursor | null },
): Promise<ScanRow[]> {
  const { pageSize: limit, scanCursor: cursor } = input;
  const result = await ctx.invoke("records.list", {
    platform,
    limit,
    offset: cursor ? 0 : input.scanOffset,
    ...(cursor && {
      before_timestamp: cursor.timestamp,
      before_received_at: cursor.receivedAt,
      before_id: cursor.id,
    }),
  });
  const { records } = asObject(result);
  if (!Array.isArray(records) || records.length > limit) {
    throw nonRetryable(`records.list must return a records array of at most ${limit} rows`);
  }

  // Even rows beyond this step's admission budget must be valid before the first lookup.
  const rows: ScanRow[] = [];
  let previous = cursor;
  for (const value of records) {
    const record = asObject(value);
    const next = requireCursor(
      record.timestamp, record.received_at, record.id,
      "records.list row requires integer timestamp, received_at, and nonblank id",
    );
    if (previous && !advancesScan(next, previous)) {
      throw nonRetryable("records.list must advance in descending timestamp, received_at, id order");
    }
    rows.push({ record, cursor: next });
    previous = next;
  }
  return rows;
}

export async function activeRunCount(
  ctx: JobScriptContext,
  jobId: string,
): Promise<number> {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke("jobs.runs.list", {
        job_definition_id: jobId,
        status,
        limit: 1_000,
      });
      const { runs } = asObject(result);
      if (!Array.isArray(runs)) {
        throw nonRetryable(`jobs.runs.list must return a runs array for ${status} jobs`);
      }
      return runs.length;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

export async function invokeBackfillJob(
  ctx: JobScriptContext,
  request: Record<string, unknown>,
): Promise<string> {
  const result = await ctx.invoke("jobs.invoke", request);
  const runId = asString(asObject(asObject(result).run).id);
  if (!runId) throw nonRetryable("jobs.invoke must return a nonblank run.id");
  return runId;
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
  nextScanCursor: ScanCursor | null;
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
  let runId: string;
  try {
    runId = await invokeBackfillJob(params.ctx, {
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
  return { runId, availableAt, alreadyAdmitted: false };
}
