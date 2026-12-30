import type { RuntimeBrowserClient } from "../runtime.ts";
import type {
  JobDefinition,
  ScheduleJob,
  ScheduleRunLogEntry,
  ScheduleStatus,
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

type ScheduleOwner = {
  client: RuntimeBrowserClient;
  refresh?: Promise<void>;
  trailing: boolean;
  selection: number;
  readGeneration: number;
  mutationFailed: boolean;
};

const owners = new WeakMap<ScheduleState, ScheduleOwner>();

function clearRuns(state: ScheduleState) {
  state.scheduleRunsJobId = null;
  state.scheduleRuns = [];
}

// Retire the whole session together, including on a disconnect that keeps the
// same client object. An old completion must never clean up a newer session.
function current(state: ScheduleState, owner: ScheduleOwner) {
  if (owners.get(state) !== owner) return false;
  if (state.connected && state.client === owner.client) return true;
  owners.delete(state);
  state.scheduleLoading = false;
  state.scheduleBusy = false;
  state.scheduleError = null;
  clearRuns(state);
  return false;
}

function scheduleOwner(state: ScheduleState): ScheduleOwner | undefined {
  const active = owners.get(state);
  if (active && current(state, active)) return active;
  if (!state.client || !state.connected) return;
  const owner = {
    client: state.client,
    trailing: false,
    selection: 0,
    readGeneration: 0,
    mutationFailed: false,
  };
  owners.set(state, owner);
  return owner;
}

async function readSchedules(client: RuntimeBrowserClient) {
  const [schedules, jobs] = await Promise.all([
    client.request<{ schedules?: ScheduleJob[] }>("schedules.list", { limit: 500 }),
    client.request<{ jobs?: JobDefinition[] }>("jobs.list", { limit: 500 }),
  ]);
  const definitions = Array.isArray(jobs.jobs) ? jobs.jobs : [];
  const rows = joinSchedulesWithJobs(
    Array.isArray(schedules.schedules) ? schedules.schedules : [],
    definitions,
  );
  return { definitions, rows, status: computeScheduleStatus(rows) };
}

export function loadScheduleJobs(state: ScheduleState): Promise<void> {
  const owner = scheduleOwner(state);
  if (!owner) return Promise.resolve();
  if (owner.refresh) {
    owner.trailing = true;
    return owner.refresh;
  }

  state.scheduleLoading = true;
  // Background refreshes can update rows, but cannot dismiss a failed action.
  if (!owner.mutationFailed) state.scheduleError = null;
  const generation = ++owner.readGeneration;
  owner.trailing = false;
  const refresh: Promise<void> = readSchedules(owner.client)
    .then(({ definitions, rows, status }) => {
      if (!current(state, owner) || owner.refresh !== refresh || owner.trailing) return;
      state.scheduleJobDefinitions = definitions;
      state.scheduleJobs = rows;
      state.scheduleStatus = status;
    })
    .catch((err) => {
      if (current(state, owner) && owner.refresh === refresh && !owner.trailing &&
          !owner.mutationFailed && owner.readGeneration === generation) {
        state.scheduleError = String(err);
      }
    })
    .finally(() => {
      if (!current(state, owner)) return;
      // A successful write can replace this pass before either list settles.
      if (owner.refresh !== refresh) return owner.refresh;
      owner.refresh = undefined;
      if (owner.trailing) return loadScheduleJobs(state);
      state.scheduleLoading = false;
    });
  owner.refresh = refresh;
  return refresh;
}

// A new write or explicit run selection dismisses the previous action's error.
function beginAction(state: ScheduleState, owner: ScheduleOwner) {
  owner.readGeneration++;
  owner.mutationFailed = false;
  state.scheduleError = null;
}

export function addScheduleJob(state: ScheduleState) {
  return changeScheduleJob(state, { method: "schedules.create" });
}

export function toggleScheduleJob(state: ScheduleState, job: ScheduleJob, enabled: boolean) {
  return changeScheduleJob(state, { method: "schedules.update", id: job.id, enabled });
}

export function runScheduleJob(state: ScheduleState, job: ScheduleJob) {
  return changeScheduleJob(state, { method: "schedules.trigger", id: job.id });
}

export function removeScheduleJob(state: ScheduleState, job: ScheduleJob) {
  return changeScheduleJob(state, { method: "schedules.delete", id: job.id });
}

async function changeScheduleJob(
  state: ScheduleState,
  action:
    | { method: "schedules.create" }
    | { method: "schedules.update"; id: string; enabled: boolean }
    | { method: "schedules.trigger"; id: string }
    | { method: "schedules.delete"; id: string },
) {
  const owner = scheduleOwner(state);
  if (!owner || state.scheduleBusy) return;
  const { client } = owner;
  const { scheduleRunsJobId, scheduleRuns } = state;
  const selection = action.method === "schedules.trigger" ? selectRuns(state, owner, action.id) : null;
  state.scheduleBusy = true;
  beginAction(state, owner);
  try {
    if (action.method === "schedules.create") {
      const form = state.scheduleForm;
      const jobDefinitionId = form.jobDefinitionId.trim();
      const expression = form.expression.trim();
      if (!jobDefinitionId) throw new Error("Job definition is required.");
      if (!expression) throw new Error("Schedule expression is required.");
      await client.request(action.method, {
        job_definition_id: jobDefinitionId,
        expression,
        name: form.name.trim() || undefined,
        timezone: form.timezone.trim() || undefined,
        active_from: form.activeFrom.trim() || undefined,
        active_until: form.activeUntil.trim() || undefined,
        enabled: form.enabled,
      });
    } else if (action.method === "schedules.update") {
      await client.request(action.method, { id: action.id, enabled: action.enabled });
    } else if (action.method === "schedules.trigger") {
      await client.request(action.method, { id: action.id, mode: "force" });
    } else {
      await client.request(action.method, { id: action.id });
    }
    if (!current(state, owner)) return;
    if (action.method === "schedules.create") {
      state.scheduleForm = { ...state.scheduleForm, name: "", activeFrom: "", activeUntil: "" };
    } else if (action.method === "schedules.delete") {
      if (state.scheduleRunsJobId === action.id) {
        owner.selection++;
        clearRuns(state);
      }
      state.scheduleJobs = state.scheduleJobs.filter((job) => job.id !== action.id);
      state.scheduleStatus = computeScheduleStatus(state.scheduleJobs);
    }

    // Replace pre-write reads immediately. The new pair also covers any queued refresh.
    owner.refresh = undefined;
    const refresh = loadScheduleJobs(state);
    if (action.method === "schedules.trigger" && owner.selection === selection) {
      await readRuns(state, owner, action.id);
    }
    await refresh;
  } catch (err) {
    if (!current(state, owner)) return;
    if (owner.selection === selection) {
      state.scheduleRunsJobId = scheduleRunsJobId;
      state.scheduleRuns = scheduleRuns;
    }
    owner.mutationFailed = true;
    state.scheduleError = String(err);
  } finally {
    if (current(state, owner)) state.scheduleBusy = false;
  }
}

export async function loadScheduleRuns(state: ScheduleState, jobId: string) {
  const owner = scheduleOwner(state);
  if (!owner) return;
  beginAction(state, owner);
  selectRuns(state, owner, jobId);
  await readRuns(state, owner, jobId);
}

function selectRuns(state: ScheduleState, owner: ScheduleOwner, jobId: string) {
  if (state.scheduleRunsJobId !== jobId) state.scheduleRuns = [];
  state.scheduleRunsJobId = jobId;
  return ++owner.selection;
}

async function readRuns(state: ScheduleState, owner: ScheduleOwner, jobId: string) {
  const { selection, readGeneration } = owner;
  try {
    const response = await owner.client.request<{ runs?: ScheduleRunLogEntry[] }>(
      "jobs.runs.list",
      { job_schedule_id: jobId, limit: 50 },
    );
    if (current(state, owner) && owner.selection === selection) {
      state.scheduleRuns = Array.isArray(response.runs) ? response.runs : [];
    }
  } catch (err) {
    if (current(state, owner) && owner.selection === selection &&
        !owner.mutationFailed && owner.readGeneration === readGeneration) {
      state.scheduleError = String(err);
    }
  }
}
