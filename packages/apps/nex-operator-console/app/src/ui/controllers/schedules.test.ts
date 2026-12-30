import { describe, expect, it, vi } from "vitest";
import { RuntimeBrowserClient } from "../runtime.ts";
import type { ScheduleJob } from "../types.ts";
import {
  addScheduleJob,
  loadScheduleJobs,
  loadScheduleRuns,
  removeScheduleJob,
  runScheduleJob,
  toggleScheduleJob,
  type ScheduleState,
} from "./schedules.ts";

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const job: ScheduleJob = {
  id: "A",
  job_definition_id: "def",
  name: null,
  expression: "0 * * * *",
  timezone: null,
  active_from: null,
  active_until: null,
  enabled: false,
  next_run_at: null,
  last_run_at: null,
  created_at: "",
  updated_at: "",
};

const definitions = { jobs: [{ id: "def", name: "current", description: "hourly" }] };
const fresh = { schedules: [{ ...job, enabled: 1 }, { ...job, id: "B" }] };

function makeState() {
  const client = new RuntimeBrowserClient({ url: "ws://console.invalid" });
  const request = vi.spyOn(client, "request");
  const state: ScheduleState = {
    client,
    connected: true,
    scheduleLoading: false,
    scheduleJobDefinitions: [],
    scheduleJobs: [job],
    scheduleStatus: { enabled: false, jobs: 1, nextWakeAtMs: null },
    scheduleError: null,
    scheduleForm: {
      jobDefinitionId: " def ",
      expression: job.expression,
      enabled: true,
      name: "Hourly",
      timezone: "",
      activeFrom: "",
      activeUntil: "",
    },
    scheduleRunsJobId: null,
    scheduleRuns: [],
    scheduleBusy: false,
  };
  return { state, client, request };
}

describe("schedule snapshots", () => {
  it("keeps the last complete pair if schedules reject and definitions arrive late", async () => {
    const { state, request } = makeState();
    const late = deferred();
    request.mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions)
      .mockRejectedValueOnce(new Error("list failed")).mockReturnValueOnce(late.promise);
    await loadScheduleJobs(state);
    const { scheduleJobs, scheduleJobDefinitions, scheduleStatus } = state;
    await loadScheduleJobs(state);
    late.resolve({ jobs: [{ id: "def", name: "stale" }] });
    await late.promise;
    expect(state.scheduleJobDefinitions).toBe(scheduleJobDefinitions);
    expect(state.scheduleJobs).toBe(scheduleJobs);
    expect(state.scheduleStatus).toBe(scheduleStatus);
    expect(state.scheduleError).toContain("list failed");
    expect(state.scheduleLoading).toBe(false);
  });

  it("does not publish early definitions or a superseded pair while waiting for a burst", async () => {
    const { state, request } = makeState();
    const first = deferred();
    const next = deferred();
    const started = deferred();
    request.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ jobs: [{ id: "old" }] })
      .mockImplementationOnce(() => {
        started.resolve(null);
        return next.promise;
      }).mockResolvedValueOnce(definitions);
    const initial = loadScheduleJobs(state);
    await Promise.resolve();
    expect(state.scheduleJobDefinitions).toEqual([]);
    const settled = vi.fn();
    const burst = Array.from({ length: 8 }, () => loadScheduleJobs(state).then(settled));
    expect(request).toHaveBeenCalledTimes(2);
    first.resolve({ schedules: [] });
    await started.promise;
    expect(state.scheduleJobs).toEqual([job]);
    expect(state.scheduleJobDefinitions).toEqual([]);
    expect(state.scheduleLoading).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    next.resolve(fresh);
    await Promise.all([initial, ...burst]);
    expect(state.scheduleJobs[0]).toMatchObject({ enabled: true, job_name: "current", job_description: "hourly" });
    expect(state.scheduleStatus).toEqual({ enabled: true, jobs: 2, nextWakeAtMs: null });
    expect(state.scheduleLoading).toBe(false);
    expect(request.mock.calls).toEqual([
      ["schedules.list", { limit: 500 }], ["jobs.list", { limit: 500 }],
      ["schedules.list", { limit: 500 }], ["jobs.list", { limit: 500 }],
    ]);
  });

  it.each([1, 2, 9])("replaces %i event refreshes during one toggle without replaying it", async (count) => {
    const { state, request } = makeState();
    const write = deferred();
    const stale = deferred();
    request.mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ jobs: [] })
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const toggle = toggleScheduleJob(state, job, true);
    const events = Array.from({ length: count }, () => loadScheduleJobs(state));
    await toggleScheduleJob(state, job, true);
    write.resolve({});
    await toggle;
    expect(state.scheduleJobs.map((row) => row.id)).toEqual(["A", "B"]);
    expect(state.scheduleBusy).toBe(false);
    expect(state.scheduleLoading).toBe(false);
    stale.resolve({ schedules: [job] });
    await Promise.all(events);
    expect(state.scheduleJobs[0]).toMatchObject({ enabled: true, job_name: "current" });
    expect(request.mock.calls).toEqual([
      ["schedules.update", { id: "A", enabled: true }],
      ["schedules.list", { limit: 500 }], ["jobs.list", { limit: 500 }],
      ["schedules.list", { limit: 500 }], ["jobs.list", { limit: 500 }],
    ]);
  });

  it.each([
    { writeFirst: true, trailing: false },
    { writeFirst: false, trailing: false },
    { writeFirst: true, trailing: true },
    { writeFirst: false, trailing: true },
  ])("keeps a toggle failure through a refresh (writeFirst=$writeFirst, trailing=$trailing)", async ({
    writeFirst, trailing,
  }) => {
    const { state, request } = makeState();
    const write = deferred();
    const list = deferred();
    request.mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(list.promise).mockResolvedValueOnce(definitions);
    if (trailing) request.mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const toggle = toggleScheduleJob(state, job, true);
    const refresh = loadScheduleJobs(state);
    const queued = trailing ? loadScheduleJobs(state) : undefined;

    if (writeFirst) {
      write.reject(new Error("toggle failed"));
      await toggle;
      expect(state.scheduleError).toContain("toggle failed");
      expect(state.scheduleLoading).toBe(true);
    }
    list.resolve(trailing ? { schedules: [] } : fresh);
    await Promise.all([refresh, queued]);
    if (!writeFirst) {
      expect(state.scheduleBusy).toBe(true);
      write.reject(new Error("toggle failed"));
      await toggle;
    }
    expect(state.scheduleError).toContain("toggle failed");
    expect(state.scheduleJobs[0]).toMatchObject({ enabled: true, job_name: "current" });
    expect(state.scheduleStatus?.jobs).toBe(2);
    expect(state.scheduleBusy).toBe(false);
    expect(state.scheduleLoading).toBe(false);
    expect(request).toHaveBeenCalledTimes(trailing ? 5 : 3);
  });

  it("keeps a write failure over a late read error until the next action", async () => {
    const { state, request } = makeState();
    const list = deferred();
    request.mockRejectedValueOnce(new Error("toggle failed"))
      .mockReturnValueOnce(list.promise).mockResolvedValueOnce(definitions)
      .mockResolvedValueOnce({}).mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const toggle = toggleScheduleJob(state, job, true);
    const refresh = loadScheduleJobs(state);
    await toggle;
    list.reject(new Error("list failed"));
    await refresh;
    expect(state.scheduleError).toContain("toggle failed");
    await toggleScheduleJob(state, job, true);
    expect(state.scheduleError).toBeNull();
    expect(state.scheduleJobs[0].enabled).toBe(true);
  });

  it("chains pre-write callers through the replacement and a refresh during that read", async () => {
    const { state, request } = makeState();
    const old = deferred();
    const replacement = deferred();
    const started = deferred();
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockImplementationOnce(() => {
        started.resolve(null);
        return replacement.promise;
      }).mockResolvedValueOnce({})
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const first = loadScheduleJobs(state);
    const queued = loadScheduleJobs(state).then(() => state.scheduleJobs.length);
    const toggle = toggleScheduleJob(state, job, true);
    await started.promise;
    const event = loadScheduleJobs(state);
    old.reject(new Error("stale"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.scheduleLoading).toBe(true);
    expect(state.scheduleError).toBeNull();
    replacement.reject(new Error("superseded"));
    expect(await queued).toBe(2);
    await Promise.all([first, toggle, event]);
    expect(state.scheduleError).toBeNull();
    expect(request).toHaveBeenCalledTimes(7);
  });
});

describe("schedule run selection", () => {
  it("binds selection immediately and distinguishes both A reads across A → B → A", async () => {
    const { state, request } = makeState();
    const first = deferred();
    const second = deferred();
    const last = deferred();
    request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(last.promise);
    const a = loadScheduleRuns(state, "A");
    const b = loadScheduleRuns(state, "B");
    expect(state.scheduleRunsJobId).toBe("B");
    second.resolve({ runs: [{ id: "B1" }] });
    await b;
    expect(state.scheduleRuns).toEqual([{ id: "B1" }]);
    const again = loadScheduleRuns(state, "A");
    expect(state.scheduleRunsJobId).toBe("A");
    expect(state.scheduleRuns).toEqual([]);
    last.resolve({ runs: [{ id: "A2" }] });
    await again;
    first.resolve({ runs: [{ id: "A1" }] });
    await a;
    expect(state.scheduleRuns).toEqual([{ id: "A2" }]);
    expect(request).toHaveBeenLastCalledWith("jobs.runs.list", { job_schedule_id: "A", limit: 50 });
  });

  it("does not let a trigger steal a later selection", async () => {
    const { state, request } = makeState();
    const trigger = deferred();
    request.mockReturnValueOnce(trigger.promise).mockResolvedValueOnce({ runs: [{ id: "B1" }] })
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const action = runScheduleJob(state, job);
    expect(state.scheduleRunsJobId).toBe("A");
    await loadScheduleRuns(state, "B");
    trigger.resolve({});
    await action;
    expect(state.scheduleRunsJobId).toBe("B");
    expect(state.scheduleRuns).toEqual([{ id: "B1" }]);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("restores the displayed runs after a failed trigger without fetching the trigger's runs", async () => {
    const { state, request } = makeState();
    const trigger = deferred();
    request.mockResolvedValueOnce({ runs: [{ id: "B1" }] }).mockReturnValueOnce(trigger.promise);
    await loadScheduleRuns(state, "B");
    const action = runScheduleJob(state, job);
    expect(state.scheduleRunsJobId).toBe("A");
    expect(state.scheduleRuns).toEqual([]);
    trigger.reject(new Error("trigger failed"));
    await action;
    expect(state.scheduleRunsJobId).toBe("B");
    expect(state.scheduleRuns).toEqual([{ id: "B1" }]);
    expect(state.scheduleError).toContain("trigger failed");
    expect(state.scheduleBusy).toBe(false);
    expect(request.mock.calls).toEqual([
      ["jobs.runs.list", { job_schedule_id: "B", limit: 50 }],
      ["schedules.trigger", { id: "A", mode: "force" }],
    ]);
  });

  it("keeps a newer selection when the trigger fails", async () => {
    const { state, request } = makeState();
    const trigger = deferred();
    request.mockResolvedValueOnce({ runs: [{ id: "B1" }] }).mockReturnValueOnce(trigger.promise)
      .mockResolvedValueOnce({ runs: [{ id: "C1" }] });
    await loadScheduleRuns(state, "B");
    const action = runScheduleJob(state, job);
    await loadScheduleRuns(state, "C");
    trigger.reject(new Error("trigger failed"));
    await action;
    expect(state.scheduleRunsJobId).toBe("C");
    expect(state.scheduleRuns).toEqual([{ id: "C1" }]);
    expect(state.scheduleError).toContain("trigger failed");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("retires pending runs and lists on delete even if the replacement read fails", async () => {
    const { state, request } = makeState();
    const list = deferred();
    const runs = deferred();
    request.mockReturnValueOnce(list.promise).mockResolvedValueOnce(definitions)
      .mockReturnValueOnce(runs.promise).mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("refresh failed")).mockResolvedValueOnce(definitions);
    const before = loadScheduleJobs(state);
    const history = loadScheduleRuns(state, job.id);
    await removeScheduleJob(state, job);
    list.resolve({ schedules: [job] });
    runs.resolve({ runs: [{ id: "deleted" }] });
    await Promise.all([before, history]);
    expect(state.scheduleJobs).toEqual([]);
    expect(state.scheduleStatus?.jobs).toBe(0);
    expect(state.scheduleRunsJobId).toBeNull();
    expect(state.scheduleRuns).toEqual([]);
    expect(state.scheduleError).toContain("refresh failed");
    expect(request).toHaveBeenNthCalledWith(4, "schedules.delete", { id: "A" });
    expect(request).toHaveBeenCalledTimes(6);
  });
});

describe("schedule client ownership", () => {
  it("clears both flags and selection on same-client disconnect without publishing errors", async () => {
    const { state, request } = makeState();
    const list = deferred();
    const trigger = deferred();
    request.mockReturnValueOnce(list.promise).mockResolvedValueOnce(definitions)
      .mockReturnValueOnce(trigger.promise);
    const old = loadScheduleJobs(state);
    const action = runScheduleJob(state, job);
    expect(state.scheduleLoading && state.scheduleBusy).toBe(true);
    state.connected = false;
    list.reject(new Error("disconnected"));
    trigger.reject(new Error("disconnected"));
    await Promise.all([old, action]);
    expect(state.scheduleLoading).toBe(false);
    expect(state.scheduleBusy).toBe(false);
    expect(state.scheduleRunsJobId).toBeNull();
    expect(state.scheduleError).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("invalidates pending reads and writes across a reconnect with the same client", async () => {
    const { state, request } = makeState();
    const runs = deferred();
    const create = deferred();
    request.mockReturnValueOnce(runs.promise).mockReturnValueOnce(create.promise)
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    const history = loadScheduleRuns(state, "A");
    const action = addScheduleJob(state);
    state.connected = false;
    await loadScheduleJobs(state);
    expect(state.scheduleBusy).toBe(false);
    state.connected = true;
    await loadScheduleJobs(state);
    runs.resolve({ runs: [{ id: "old" }] });
    create.resolve({});
    await Promise.all([history, action]);
    expect(state.scheduleRuns).toEqual([]);
    expect(state.scheduleRunsJobId).toBeNull();
    expect(state.scheduleForm.name).toBe("Hourly");
    expect(request).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenNthCalledWith(2, "schedules.create", {
      job_definition_id: "def", expression: job.expression, name: "Hourly", enabled: true,
      timezone: undefined, active_from: undefined, active_until: undefined,
    });
  });

  it("ignores a replaced trigger and list while the new client is loading and writing", async () => {
    const { state, request } = makeState();
    const list = deferred();
    const trigger = deferred();
    request.mockReturnValueOnce(list.promise).mockResolvedValueOnce({})
      .mockReturnValueOnce(trigger.promise);
    const old = loadScheduleJobs(state);
    const action = runScheduleJob(state, job);
    const next = makeState();
    const currentList = deferred();
    const write = deferred();
    next.request.mockReturnValueOnce(currentList.promise).mockResolvedValueOnce(definitions)
      .mockReturnValueOnce(write.promise);
    state.client = next.client;
    const current = loadScheduleJobs(state);
    const toggle = toggleScheduleJob(state, job, true);
    trigger.resolve({});
    list.resolve({ schedules: [] });
    await Promise.all([old, action]);
    expect(state.scheduleRunsJobId).toBeNull();
    expect(state.scheduleJobs).toEqual([job]);
    expect(state.scheduleBusy).toBe(true);
    expect(state.scheduleLoading).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
    expect(next.request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith("schedules.trigger", { id: "A", mode: "force" });
    currentList.reject(new Error("older read"));
    await current;
    expect(state.scheduleError).toBeNull();
    write.reject(new Error("current write"));
    await toggle;
    expect(state.scheduleError).toContain("current write");
    expect(state.scheduleBusy).toBe(false);
    expect(state.scheduleLoading).toBe(false);
  });

  it.each(["replace", "reconnect"])("ignores a failed trigger after client %s", async (change) => {
    const { state, request } = makeState();
    const trigger = deferred();
    request.mockResolvedValueOnce({ runs: [{ id: "B1" }] }).mockReturnValueOnce(trigger.promise);
    await loadScheduleRuns(state, "B");
    const old = runScheduleJob(state, job);
    if (change === "reconnect") {
      state.connected = false;
      await loadScheduleJobs(state);
      state.connected = true;
    }
    const next = change === "replace" ? makeState() : { client: state.client, request };
    state.client = next.client;
    const write = deferred();
    next.request.mockResolvedValueOnce({ runs: [{ id: "C1" }] }).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(definitions);
    await loadScheduleRuns(state, "C");
    const current = toggleScheduleJob(state, job, true);
    trigger.reject(new Error("old trigger"));
    await old;
    expect(state.scheduleError).toBeNull();
    expect(state.scheduleRunsJobId).toBe("C");
    expect(state.scheduleRuns).toEqual([{ id: "C1" }]);
    expect(state.scheduleBusy).toBe(true);
    write.resolve({});
    await current;
    expect(state.scheduleBusy).toBe(false);
  });

  it("does not refresh a replacement client when a triggered run read finishes late", async () => {
    const { state, request } = makeState();
    const history = deferred();
    const started = deferred();
    request.mockImplementation(async (method) => {
      if (method === "jobs.runs.list") {
        started.resolve(null);
        return history.promise;
      }
      return {};
    });
    const action = runScheduleJob(state, job);
    await started.promise;
    const next = makeState();
    state.client = next.client;
    history.reject(new Error("stale history"));
    await action;
    expect(next.request).not.toHaveBeenCalled();
    expect(state.scheduleRunsJobId).toBeNull();
    expect(state.scheduleBusy).toBe(false);
    expect(state.scheduleError).toBeNull();
  });
});
