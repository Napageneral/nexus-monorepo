import type { JobScriptContext } from "./context.js";
import { asInteger, asObject, asString, boundedInteger, nonRetryable } from "./mail-evidence.js";

export function isIdempotencyPayloadMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("idempotency_key_payload_mismatch");
}

export async function activeBackfillRuns(ctx: JobScriptContext, jobId: string) {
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

export type ScanCursor = { timestamp: number; receivedAt: number; id: string };
export type BackfillRow = { record: Record<string, unknown>; cursor: ScanCursor };

function advancesScan(next: ScanCursor, previous: ScanCursor): boolean {
  if (next.timestamp !== previous.timestamp) return next.timestamp < previous.timestamp;
  if (next.receivedAt !== previous.receivedAt) return next.receivedAt < previous.receivedAt;
  return next.id < previous.id;
}

export async function listBackfillRows(
  ctx: JobScriptContext,
  platform: "gmail" | "nex-derived",
  limit: number,
  cursor: ScanCursor | null,
): Promise<BackfillRow[]> {
  const result = await ctx.invoke("records.list", {
    platform,
    limit,
    offset: 0,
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

  // Check the entire descending page before either job can admit even its first row.
  const rows: BackfillRow[] = [];
  let previous = cursor;
  for (const value of records) {
    const record = asObject(value);
    const { timestamp, received_at: receivedAt } = record;
    const id = asString(record.id);
    if (
      typeof timestamp !== "number" ||
      !Number.isSafeInteger(timestamp) ||
      typeof receivedAt !== "number" ||
      !Number.isSafeInteger(receivedAt) ||
      !id
    ) {
      throw nonRetryable("records.list row requires integer timestamp, received_at, and nonblank id");
    }
    const next = { timestamp, receivedAt, id };
    if (previous && !advancesScan(next, previous)) {
      throw nonRetryable("records.list must advance in descending timestamp, received_at, id order");
    }
    rows.push({ record, cursor: next });
    previous = next;
  }
  return rows;
}

export function readBackfillCursor(
  input: Record<string, unknown>,
  incompleteMessage: string,
): ScanCursor | null {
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
    throw nonRetryable(incompleteMessage);
  }
  return cursorCount === 3 ? cursorFields : null;
}

export function readBackfillPage(input: Record<string, unknown>, maximumPageSize: number) {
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
    maximum: maximumPageSize,
    label: "page_size",
  });
  return { step, pageSize };
}
