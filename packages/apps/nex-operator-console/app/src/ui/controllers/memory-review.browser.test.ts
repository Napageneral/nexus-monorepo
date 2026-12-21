import { afterEach, expect, it } from "vitest";
import {
  loadMemoryRuns, loadMemoryRunEpisodes, loadMemoryEpisodeInspector, type MemoryReviewState,
} from "./memory-review";

const original = location.href;
afterEach(() => history.replaceState({}, "", original));

function review() {
  history.replaceState({}, "", "/memory");
  const delayed = new Map<string, (value: unknown) => void>();
  const state = {
    connected: true, memoryQualityScope: "run", memoryQualityBucket: "episodes_failed",
    memorySearchQuery: "",
    client: {
      async request(method: string, params: { run_id?: string; episode_id?: string }) {
        const id = params.episode_id || params.run_id;
        if (method.endsWith("runs.list")) return { runs: [{ id: "A" }] };
        if (delayed.has(method + id)) {
          return new Promise(resolve => delayed.set(method + id, resolve));
        }
        if (method.endsWith("episodes.list")) return { episodes: [{ id: id + "1" }] };
        return { id };
      },
    },
  } as unknown as MemoryReviewState;
  return { state, delayed };
}

it("keeps the latest run, quality, inspector and URL when an outer refresh finishes last", async () => {
  const { state, delayed } = review();
  const key = "memory.review.run.episodes.listA";
  delayed.set(key, () => { throw Error("not waiting"); });
  const old = loadMemoryRuns(state);
  await Promise.resolve();
  await loadMemoryRunEpisodes(state, "B");
  delayed.get(key)!({ episodes: [{ id: "A1" }] });
  await old;
  expect(state.memorySelectedRunId).toBe("B");
  expect(state.memorySelectedEpisodeId).toBe("B1");
  expect(state.memoryEpisodeDetail).toMatchObject({ id: "B1" });
  expect(state.memoryQualityItems).toMatchObject({ id: "B" });
  expect(location.search).toContain("memory_run=B");
  expect(location.search).toContain("memory_episode=B1");
  expect(state.memoryLoading || state.memoryEpisodesLoading).toBe(false);
});

it("suppresses a retired output failure and late quality response after leaving Memory", async () => {
  const { state, delayed } = review();
  const output = "memory.review.episode.outputs.getA";
  delayed.set(output, () => {});
  const old = loadMemoryEpisodeInspector(state, "A");
  await loadMemoryEpisodeInspector(state, "B");
  delayed.get(output)!(Promise.reject(new Error("retired")));
  await old;
  expect(state.memoryError).toBeNull();
  expect(state.memoryEpisodeOutputs).toMatchObject({ id: "B" });
  expect(state.memoryInspectorLoading).toBe(false);
  const key = "memory.review.run.episodes.listC";
  delayed.set(key, () => {});
  const next = loadMemoryRunEpisodes(state, "C");
  history.replaceState({}, "", "/home?other=1");
  delayed.get(key)!({ episodes: [{ id: "C1" }] });
  await next;
  expect(location.search).toBe("?other=1");
  expect(state.memoryEpisodesLoading).toBe(false);
});

it("rejects old quality items even when the run is selected again", async () => {
  const { state, delayed } = review();
  const key = "memory.review.quality.items.listA";
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const request = state.client!.request;
  state.client!.request = (method, params) => {
    if (method.endsWith("items.list")) started();
    return request(method, params);
  };
  delayed.set(key, () => {});
  const old = loadMemoryRunEpisodes(state, "A");
  await waiting;
  const finish = delayed.get(key)!;
  delayed.delete(key);
  await loadMemoryRunEpisodes(state, "B");
  await loadMemoryRunEpisodes(state, "A");
  finish({ id: "old" });
  await old;
  expect(state.memoryQualityItems).toMatchObject({ id: "A" });
  expect(state.memoryQualityItemsLoading).toBe(false);
});

it("keeps the Home preload out of the destination URL", async () => {
  const { state } = review();
  history.replaceState({}, "", "/home?other=1");
  await loadMemoryRuns(state);
  expect(location.search).toBe("?other=1");
});

it("drops a pending inspector when the next refresh has no runs", async () => {
  const { state, delayed } = review();
  const key = "memory.review.episode.outputs.getA";
  delayed.set(key, () => {});
  const old = loadMemoryEpisodeInspector(state, "A");
  state.client!.request = async <T>() => ({ runs: [] }) as T;
  await loadMemoryRuns(state);
  delayed.get(key)!({ id: "A" });
  await old;
  expect(state.memoryEpisodeOutputs).toBeNull();
  expect(state.memoryInspectorLoading).toBe(false);
  expect(location.search).not.toContain("memory_episode");
});
