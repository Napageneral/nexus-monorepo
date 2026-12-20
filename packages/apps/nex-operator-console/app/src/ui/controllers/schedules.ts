import type { RuntimeBrowserClient } from "../runtime.ts";
import type {
  JobDefinition,
  ScheduleJob,
  ScheduleRunLogEntry,
  ScheduleStatus,
  SessionsListResult,
} from "../types.ts";
import type { ScheduleFormState } from "../ui-types.ts";

export interface JobQueueEntry {
  id: string;
  job_definition_id: string;
  queue_status: string;
  attempt_count: number;
  created_at: string;
  lease_expires_at: string | null;
}

export type AutomationMeeseeksEntry = {
  id: string;
  agentId: string;
  automationId: string;
  sessionCount: number;
  lastSeenAt: number | null;
  platforms: string[];
  sampleSessionKey: string;
};

export type ScheduleState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  scheduleLoading: boolean;
  scheduleJobDefinitions: JobDefinition[];
  scheduleJobs: ScheduleJob[];
  scheduleStatus: ScheduleStatus | null;
  scheduleError: string | null;
  scheduleForm: ScheduleFormState;
  scheduleRunsJobId: string | null;
  scheduleRuns: ScheduleRunLogEntry[];
  scheduleBusy: boolean;
  automationMeeseeksLoading: boolean;
  automationMeeseeksError: string | null;
  automationMeeseeks: AutomationMeeseeksEntry[];
};

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function joinSchedulesWithJobs(
  schedules: ScheduleJob[],
  jobDefinitions: JobDefinition[],
): ScheduleJob[] {
  const jobById = new Map(jobDefinitions.map((job) => [job.id, job]));
  return schedules.map((schedule) => {
    const job = jobById.get(schedule.job_definition_id);
    return {
      ...schedule,
      enabled: Boolean(schedule.enabled),
      job_name: job?.name ?? null,
      job_description: job?.description ?? null,
    };
  });
}

function computeScheduleStatus(schedules: ScheduleJob[]): ScheduleStatus {
  const nextWakeAtMs =
    schedules
      .map((schedule) => parseTimestamp(schedule.next_run_at))
      .filter((value): value is number => typeof value === "number")
      .toSorted((a, b) => a - b)[0] ?? null;
  return {
    enabled: schedules.some((schedule) => schedule.enabled),
    jobs: schedules.length,
    nextWakeAtMs,
  };
}

async function loadJobDefinitions(state: ScheduleState) {
  const response = await state.client!.request<{ jobs?: JobDefinition[] }>("jobs.list", {
    limit: 500,
  });
  state.scheduleJobDefinitions = Array.isArray(response.jobs) ? response.jobs : [];
}

export async function loadScheduleJobs(state: ScheduleState) {
  if (!state.client || !state.connected || state.scheduleLoading) {
    return;
  }
  state.scheduleLoading = true;
  state.scheduleError = null;
  try {
    const [schedulesResponse] = await Promise.all([
      state.client.request<{ schedules?: ScheduleJob[] }>("schedules.list", { limit: 500 }),
      loadJobDefinitions(state),
    ]);
    const schedules = Array.isArray(schedulesResponse.schedules) ? schedulesResponse.schedules : [];
    state.scheduleJobs = joinSchedulesWithJobs(schedules, state.scheduleJobDefinitions);
    state.scheduleStatus = computeScheduleStatus(state.scheduleJobs);
  } catch (err) {
    state.scheduleError = String(err);
  } finally {
    state.scheduleLoading = false;
  }
}

export async function loadAutomationMeeseeks(state: ScheduleState) {
  if (!state.client || !state.connected || state.automationMeeseeksLoading) {
    return;
  }
  state.automationMeeseeksLoading = true;
  state.automationMeeseeksError = null;
  try {
    const response = await state.client.request<SessionsListResult>("agents.sessions.list", {
      search: "meeseeks:",
      includeGlobal: true,
      includeUnknown: true,
      activeMinutes: 60 * 24 * 14,
      limit: 500,
    });
    const sessions = Array.isArray(response.sessions) ? response.sessions : [];
    type Group = Omit<AutomationMeeseeksEntry, "platforms"> & { platforms: Set<string> };
    const grouped = new Map<string, Group>();

    for (const session of sessions) {
      if (typeof session.key !== "string" || !session.key.startsWith("meeseeks:")) {
        continue;
      }
      const [, agent, automation, , source] = session.key.split(":");
      const agentId = agent?.trim();
      const automationId = automation?.trim();
      if (!agentId || !automationId) {
        continue;
      }
      const id = `${agentId}:${automationId}`;
      let group = grouped.get(id);
      if (!group) {
        group = {
          id,
          agentId,
          automationId,
          sessionCount: 0,
          lastSeenAt: null,
          platforms: new Set(),
          sampleSessionKey: session.key,
        };
        grouped.set(id, group);
      }
      group.sessionCount += 1;
      const updatedAt = session.updatedAt;
      if (
        typeof updatedAt === "number" &&
        Number.isFinite(updatedAt) &&
        (group.lastSeenAt === null || updatedAt > group.lastSeenAt)
      ) {
        group.lastSeenAt = updatedAt;
      }
      const platform = source?.trim();
      if (platform) {
        group.platforms.add(platform);
      }
    }

    state.automationMeeseeks = [...grouped.values()]
      .map((group) => ({
        id: group.id,
        agentId: group.agentId,
        automationId: group.automationId,
        sessionCount: group.sessionCount,
        lastSeenAt: group.lastSeenAt,
        platforms: [...group.platforms].toSorted((a, b) => a.localeCompare(b)),
        sampleSessionKey: group.sampleSessionKey,
      }))
      .toSorted((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  } catch (err) {
    state.automationMeeseeksError = String(err);
  } finally {
    state.automationMeeseeksLoading = false;
  }
}

export async function addScheduleJob(state: ScheduleState) {
  if (!state.client || !state.connected || state.scheduleBusy) {
    return;
  }
  state.scheduleBusy = true;
  state.scheduleError = null;
  try {
    const jobDefinitionId = state.scheduleForm.jobDefinitionId.trim();
    const expression = state.scheduleForm.expression.trim();
    if (!jobDefinitionId) {
      throw new Error("Job definition is required.");
    }
    if (!expression) {
      throw new Error("Schedule expression is required.");
    }
    await state.client.request("schedules.create", {
      job_definition_id: jobDefinitionId,
      expression,
      name: state.scheduleForm.name.trim() || undefined,
      timezone: state.scheduleForm.timezone.trim() || undefined,
      active_from: state.scheduleForm.activeFrom.trim() || undefined,
      active_until: state.scheduleForm.activeUntil.trim() || undefined,
      enabled: state.scheduleForm.enabled,
    });
    state.scheduleForm = {
      ...state.scheduleForm,
      name: "",
      activeFrom: "",
      activeUntil: "",
    };
    await loadScheduleJobs(state);
  } catch (err) {
    state.scheduleError = String(err);
  } finally {
    state.scheduleBusy = false;
  }
}

export function toggleScheduleJob(state: ScheduleState, job: ScheduleJob, enabled: boolean) {
  return changeScheduleJob(state, job, { method: "schedules.update", enabled });
}

export function runScheduleJob(state: ScheduleState, job: ScheduleJob) {
  return changeScheduleJob(state, job, { method: "schedules.trigger" });
}

export function removeScheduleJob(state: ScheduleState, job: ScheduleJob) {
  return changeScheduleJob(state, job, { method: "schedules.delete" });
}

async function changeScheduleJob(
  state: ScheduleState,
  job: ScheduleJob,
  action:
    | { method: "schedules.update"; enabled: boolean }
    | { method: "schedules.trigger" }
    | { method: "schedules.delete" },
) {
  if (!state.client || !state.connected || state.scheduleBusy) {
    return;
  }
  state.scheduleBusy = true;
  state.scheduleError = null;
  try {
    if (action.method === "schedules.update") {
      await state.client.request(action.method, { id: job.id, enabled: action.enabled });
    } else if (action.method === "schedules.trigger") {
      await state.client.request(action.method, { id: job.id, mode: "force" });
      await loadScheduleRuns(state, job.id);
    } else {
      await state.client.request(action.method, { id: job.id });
      if (state.scheduleRunsJobId === job.id) {
        state.scheduleRunsJobId = null;
        state.scheduleRuns = [];
      }
    }
    await loadScheduleJobs(state);
  } catch (err) {
    state.scheduleError = String(err);
  } finally {
    state.scheduleBusy = false;
  }
}

export async function loadScheduleRuns(state: ScheduleState, jobId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  try {
    const response = await state.client.request<{ runs?: ScheduleRunLogEntry[] }>(
      "jobs.runs.list",
      {
        job_schedule_id: jobId,
        limit: 50,
      },
    );
    state.scheduleRunsJobId = jobId;
    state.scheduleRuns = Array.isArray(response.runs) ? response.runs : [];
  } catch (err) {
    state.scheduleError = String(err);
  }
}
