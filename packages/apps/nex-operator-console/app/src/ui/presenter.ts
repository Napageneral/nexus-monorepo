import type { ScheduleJob, RuntimeSessionRow } from "./types.ts";
import { formatRelativeTimestamp, formatMs } from "./format.ts";

export function formatNextRun(ms?: number | null) {
  if (!ms) {
    return "n/a";
  }
  return `${formatMs(ms)} (${formatRelativeTimestamp(ms)})`;
}

export function formatSessionTokens(row: RuntimeSessionRow) {
  if (row.totalTokens == null) {
    return "n/a";
  }
  const total = row.totalTokens ?? 0;
  const ctx = row.contextTokens ?? 0;
  return ctx ? `${total} / ${ctx}` : String(total);
}

export function formatScheduleSpec(job: ScheduleJob) {
  const timezone = job.timezone?.trim();
  return `Schedule ${job.expression}${timezone ? ` (${timezone})` : ""}`;
}

export function formatSchedulePayload(job: ScheduleJob) {
  const jobName = job.job_name?.trim();
  return jobName ? `Job: ${jobName}` : `Job definition: ${job.job_definition_id}`;
}
