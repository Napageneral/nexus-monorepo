import { expect, it, vi } from "vitest";
import { loadMonitorHistory, loadMonitorStats } from "./monitor";

it("protects history and stats independently, including errors and redraws", async () => {
  const pending: Array<(value: unknown) => void> = [];
  const request = vi.fn(() => new Promise(resolve => pending.push(resolve)));
  const state = {
    client: { request }, connected: true, monitorHistoryOps: [], monitorHistoryTotal: 0,
    monitorHistoryLoading: false, monitorHistoryError: null, monitorStats: null,
    monitorStatsLoading: false, requestUpdate: vi.fn(),
  } as unknown as Parameters<typeof loadMonitorHistory>[0];
  const old = loadMonitorHistory(state, { offset: 0 });
  const olderStats = loadMonitorStats(state);
  const stale = loadMonitorHistory(state, { offset: 50 });
  const latest = loadMonitorHistory(state, { method: "new" });
  const stats = loadMonitorStats(state);
  pending[2](Promise.reject(new Error("stale")));
  await stale;
  expect(state.monitorHistoryLoading).toBe(true);
  expect(state.requestUpdate).not.toHaveBeenCalled();
  pending[3]({ total: 1, operations: [{ method: "new" }] });
  pending[4]({ total: 9 });
  await Promise.all([latest, stats]);
  pending[1]({ total: 0 });
  pending[0]({ total: 99 });
  await Promise.all([old, olderStats]);
  expect(state.monitorHistoryOps[0].method).toBe("new");
  expect(state.monitorHistoryTotal).toBe(1);
  expect(state.monitorStats?.totalOperations).toBe(9);
  expect(state.monitorHistoryError).toBeNull();
  expect(state.monitorHistoryLoading || state.monitorStatsLoading).toBe(false);
  expect(state.requestUpdate).toHaveBeenCalledTimes(2);
});
