import type { JobScriptContext } from "./context.js";
import { canonicalJson, sha256 } from "./mail-evidence.js";
import {
  MOONSLEEP_CLAIMS_WORKFLOW_DEFAULT_MAX_CLASSIFICATION_LAG_MS,
  MOONSLEEP_CLAIMS_WORKFLOW_HEALTH_PRODUCER_ID,
  MOONSLEEP_CLAIMS_WORKFLOW_HEALTH_VERSION,
} from "./workflow-health-contract.js";
type RuntimeRecord = {
  id?: unknown;
  platform?: unknown;
  timestamp?: unknown;
  received_at?: unknown;
  metadata?: unknown;
};

type JobRun = {
  id?: unknown;
  output_json?: unknown;
  completed_at?: unknown;
  created_at?: unknown;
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

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim()) {
    return {};
  }
  try {
    return asObject(JSON.parse(value));
  } catch {
    return {};
  }
}

function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

function recordWatermark(record: RuntimeRecord | null) {
  if (!record) {
    return null;
  }
  return {
    source_record_id: asString(record.id),
    source_timestamp_ms: asInteger(record.timestamp, asInteger(record.received_at, 0)),
    received_at_ms: asInteger(record.received_at, asInteger(record.timestamp, 0)),
  };
}

async function latestCompletedSource(params: {
  ctx: JobScriptContext;
  jobDefinitionId: string;
  outputField?: string;
}): Promise<{ run: JobRun; record: RuntimeRecord } | null> {
  const listed = await params.ctx.invoke<{ runs?: JobRun[] }>("jobs.runs.list", {
    job_definition_id: params.jobDefinitionId,
    status: "completed",
    limit: 100,
    offset: 0,
  });
  for (const run of Array.isArray(listed.runs) ? listed.runs : []) {
    const output = parseJsonObject(run.output_json);
    const sourceRecordId = asString(output[params.outputField ?? "source_record_id"]);
    if (!sourceRecordId) {
      continue;
    }
    const read = await params.ctx.invoke<{ record?: RuntimeRecord }>("records.get", {
      id: sourceRecordId,
    });
    if (read.record && asString(read.record.id) === sourceRecordId) {
      return { run, record: read.record };
    }
  }
  return null;
}

async function jobRunCounts(ctx: JobScriptContext, jobDefinitionId: string) {
  const statuses = ["queued", "running"] as const;
  const counts = await Promise.all(
    statuses.map(async (status) => {
      const listed = await ctx.invoke<{ runs?: JobRun[] }>("jobs.runs.list", {
        job_definition_id: jobDefinitionId,
        status,
        limit: 1_000,
        offset: 0,
      });
      return [status, Array.isArray(listed.runs) ? listed.runs.length : 0] as const;
    }),
  );
  const failed = await ctx.invoke<{ idempotency?: unknown[] }>("jobs.idempotency.list", {
    job_definition_id: jobDefinitionId,
    status: "failed",
    limit: 1_000,
    offset: 0,
  });
  return {
    ...(Object.fromEntries(counts) as Record<(typeof statuses)[number], number>),
    failed: Array.isArray(failed.idempotency) ? failed.idempotency.length : 0,
  };
}

export async function executeMoonSleepClaimsWorkflowHealth(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const classifierJobId = asString(config.classifier_job_id);
  const admissionJobId = asString(config.admission_job_id);
  const investigatorJobId = asString(config.investigator_job_id);
  if (!classifierJobId || !admissionJobId || !investigatorJobId) {
    throw nonRetryable("admission_job_id, classifier_job_id, and investigator_job_id are required");
  }
  const maxClassificationLagMs = asInteger(
    config.max_classification_lag_ms,
    MOONSLEEP_CLAIMS_WORKFLOW_DEFAULT_MAX_CLASSIFICATION_LAG_MS,
  );
  if (maxClassificationLagMs < 60_000 || maxClassificationLagMs > 24 * 60 * 60 * 1_000) {
    throw nonRetryable("max_classification_lag_ms must be between one minute and one day");
  }

  const [admitted, classified, investigated, classifierRuns, investigatorRuns] = await Promise.all([
    latestCompletedSource({
      ctx,
      jobDefinitionId: admissionJobId,
      outputField: "latest_admitted_source_record_id",
    }),
    latestCompletedSource({ ctx, jobDefinitionId: classifierJobId }),
    latestCompletedSource({ ctx, jobDefinitionId: investigatorJobId }),
    jobRunCounts(ctx, classifierJobId),
    jobRunCounts(ctx, investigatorJobId),
  ]);
  if (!admitted) {
    throw nonRetryable("Claims workflow health found no admitted Gmail source record");
  }
  const admittedWatermark = recordWatermark(admitted.record);
  const classifiedWatermark = recordWatermark(classified?.record ?? null);
  const investigatorWatermark = recordWatermark(investigated?.record ?? null);
  const admittedTimestamp = admittedWatermark?.source_timestamp_ms ?? 0;
  const classifiedTimestamp = classifiedWatermark?.source_timestamp_ms ?? 0;
  const classificationLagMs = Math.max(0, admittedTimestamp - classifiedTimestamp);
  const issues: string[] = [];
  if (!classifiedWatermark) {
    issues.push("classification_watermark_missing");
  } else if (classificationLagMs > maxClassificationLagMs) {
    issues.push("classification_watermark_stale");
  }
  if (classifierRuns.failed > 0) {
    issues.push("classifier_failures_present");
  }
  if (investigatorRuns.failed > 0) {
    issues.push("investigator_failures_present");
  }
  const healthy = issues.length === 0;
  const assertion = {
    healthy,
    checked_at: ctx.now.toISOString(),
    admitted_claims_evidence: {
      ...admittedWatermark,
      completed_scope_run_id: asString(admitted.run.id) || null,
      completed_at: asString(admitted.run.completed_at) || null,
    },
    relevance_classification: {
      ...classifiedWatermark,
      completed_run_id: asString(classified?.run.id) || null,
      completed_at: asString(classified?.run.completed_at) || null,
      lag_ms: classificationLagMs,
      queued_count: classifierRuns.queued,
      running_count: classifierRuns.running,
      failed_count: classifierRuns.failed,
    },
    investigator_dispatch: {
      ...investigatorWatermark,
      completed_run_id: asString(investigated?.run.id) || null,
      completed_at: asString(investigated?.run.completed_at) || null,
      queued_count: investigatorRuns.queued,
      running_count: investigatorRuns.running,
      failed_count: investigatorRuns.failed,
    },
    max_classification_lag_ms: maxClassificationLagMs,
    issues,
  };
  const assertionId = sha256(
    canonicalJson({
      admitted_source_record_id: admittedWatermark?.source_record_id,
      classified_run_id: asString(classified?.run.id) || null,
      investigator_run_id: asString(investigated?.run.id) || null,
      issues,
    }),
  );
  const committed = await ctx.derivedRecords.commit({
    source_record_id: asString(admitted.record.id),
    producer_id: MOONSLEEP_CLAIMS_WORKFLOW_HEALTH_PRODUCER_ID,
    producer_version: MOONSLEEP_CLAIMS_WORKFLOW_HEALTH_VERSION,
    assertion_id: assertionId,
    assertion,
  });
  if (!healthy) {
    throw new Error(`MoonSleep Claims workflow health failed: ${issues.join(",")}`);
  }
  return {
    ok: true,
    health_record_id: committed.record_id,
    ...assertion,
  };
}

export default executeMoonSleepClaimsWorkflowHealth;
