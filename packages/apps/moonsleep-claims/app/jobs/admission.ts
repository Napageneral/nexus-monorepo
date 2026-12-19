import type { JobScriptContext } from "./context.js";
import { asInteger, asString, boundedInteger, nonRetryable } from "./mail-evidence.js";

export function isIdempotencyPayloadMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("idempotency_key_payload_mismatch");
}

export async function activeBackfillRuns(ctx: JobScriptContext, jobId: string) {
  const counts = await Promise.all(
    ["queued", "running"].map(async (status) => {
      const result = await ctx.invoke<{ runs?: unknown[] }>("jobs.runs.list", {
        job_definition_id: jobId,
        status,
        limit: 1_000,
      });
      return Array.isArray(result.runs) ? result.runs.length : 0;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

export function readBackfillCursor(input: Record<string, unknown>, incompleteMessage: string) {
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
