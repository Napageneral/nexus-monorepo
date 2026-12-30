import type { JobScriptContext } from "./context.js";
import { asInteger, asObject, asString, canonicalJson, nonRetryable, sha256 } from "./mail-evidence.js";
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

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) {
    return asObject(value);
  }
  try {
    return asObject(JSON.parse(value));
  } catch {
    return {};
  }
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

const countLimit = 1_000;

async function listJobRows(
  ctx: JobScriptContext,
  jobDefinitionId: string,
  status: "completed" | "queued" | "running" | "failed",
): Promise<Record<string, unknown>[]> {
  const method = status === "failed" ? "jobs.idempotency.list" : "jobs.runs.list";
  const field = status === "failed" ? "idempotency" : "runs";
  const limit = status === "completed" ? 100 : countLimit;
  const response = asObject(
    await ctx.invoke(method, { job_definition_id: jobDefinitionId, status, limit, offset: 0 }),
  );
  const rows = response[field];
  if (!Object.hasOwn(response, field) || !Array.isArray(rows) || rows.length > limit) {
    throw nonRetryable(
      `${method} (${status}) requires ${field} to be an array of at most ${limit} rows`,
    );
  }
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw nonRetryable(`${method} (${status}) requires object rows in ${field}`);
    }
  }
  return rows;
}

async function latestCompletedSource(params: {
  ctx: JobScriptContext;
  jobDefinitionId: string;
  outputField?: string;
}): Promise<{ run: JobRun; record: RuntimeRecord } | null> {
  const runs = await listJobRows(params.ctx, params.jobDefinitionId, "completed");
  for (const run of runs) {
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
  const [queued, running] = await Promise.all([
    listJobRows(ctx, jobDefinitionId, "queued"),
    listJobRows(ctx, jobDefinitionId, "running"),
  ]);
  const failed = await listJobRows(ctx, jobDefinitionId, "failed");
  return { queued: queued.length, running: running.length, failed: failed.length };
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
  // The worker permits only offset zero. A full page proves a minimum, even at exactly 1,000.
  const lowerBounds = (["queued", "running", "failed"] as const).flatMap((status) => [
    ...(classifierRuns[status] >= countLimit ? [`relevance_classification.${status}_count`] : []),
    ...(investigatorRuns[status] >= countLimit ? [`investigator_dispatch.${status}_count`] : []),
  ]);
  const assertion = {
    ...(lowerBounds.length ? { count_lower_bounds: lowerBounds } : {}),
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
  // One immutable identity per observation, including the clock, counts and watermarks.
  const assertionId = sha256(canonicalJson(assertion));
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
